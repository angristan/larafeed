import { Effect, Schema } from 'effect';
import type { Hono } from 'hono';

import { errorTag, ValidationError } from '../errors';
import {
    isRequestBodyTooLarge,
    type RequestBodyError,
} from '../http/request-body';
import { Auth, runRequest } from '../http/route';
import { Reader } from '../reader/service';
import {
    type CompatibilityContext,
    type CompatibilityRouteOptions,
    decodeParameters,
    IntFromDigits,
    json,
    preAuthenticationRateLimitKey,
    requestParameters,
} from './http';
import { feverItem, parseCompatibilityItemId } from './protocol';
import { Compat } from './repository';

const feverFailure = (error: unknown): Response => {
    if (isRequestBodyTooLarge(error)) {
        return json({ api_version: 3, auth: 0 }, 413);
    }

    switch (errorTag(error)) {
        case 'AuthenticationFailed':
        case 'ValidationError':
            return json({ api_version: 3, auth: 0 });
        case 'RateLimited':
            return json({ api_version: 3, auth: 1 }, 429);
        case 'StorageError':
            return json({ api_version: 3, auth: 0 }, 503);
        // Marking an item that is gone still succeeds.
        case 'NotFound':
            return json({ api_version: 3, auth: 1 });
        default:
            return json({ api_version: 3, auth: 0 }, 500);
    }
};

const feverRequestParameters = (
    request: Request,
): Effect.Effect<URLSearchParams, ValidationError | RequestBodyError> =>
    Effect.gen(function* () {
        const search = new URL(request.url).searchParams;
        // GET is an unauthenticated Fever discovery probe. Credentials in a
        // URL can persist in platform logs, browser history, and proxies.
        if (request.method !== 'POST' || search.has('api_key')) {
            return yield* Effect.fail(new ValidationError());
        }
        return yield* requestParameters(request);
    });

const FeverAuthForm = Schema.Struct({
    api_key: Schema.String.check(Schema.isBetweenLength(1, 32)),
});

const FeverItemsQuery = Schema.Struct({
    since_id: Schema.optionalKey(IntFromDigits(0, Number.MAX_SAFE_INTEGER)),
    // Zero means no upper bound.
    max_id: Schema.optionalKey(IntFromDigits(0, Number.MAX_SAFE_INTEGER)),
});

const feedsGroups = (
    subscriptions: readonly {
        readonly categoryId: number;
        readonly feedId: number;
    }[],
) => {
    const grouped = new Map<number, number[]>();
    for (const subscription of subscriptions) {
        const ids = grouped.get(subscription.categoryId) ?? [];
        ids.push(subscription.feedId);
        grouped.set(subscription.categoryId, ids);
    }
    return [...grouped]
        .sort(([left], [right]) => left - right)
        .map(([groupId, feedIds]) => ({
            group_id: groupId,
            feed_ids: feedIds.join(','),
        }));
};

export const registerFeverRoutes = (
    app: Hono<{ Bindings: Env }>,
    { provideServices, syncRateLimit, nowSeconds }: CompatibilityRouteOptions,
): void => {
    const feverHandler = (context: CompatibilityContext) =>
        runRequest(
            context.req.raw,
            Effect.gen(function* () {
                yield* syncRateLimit(
                    context.env,
                    preAuthenticationRateLimitKey(context, 'fever'),
                );
                const parameters = yield* feverRequestParameters(
                    context.req.raw,
                );
                const { api_key: apiKey } = yield* decodeParameters(
                    parameters,
                    FeverAuthForm,
                );
                return yield* feverResponse(context, parameters, apiKey).pipe(
                    provideServices(context.env),
                );
            }),
            feverFailure,
        );

    const feverResponse = (
        context: CompatibilityContext,
        parameters: URLSearchParams,
        apiKey: string,
    ) =>
        Effect.gen(function* () {
            const auth = yield* Auth;
            const authentication =
                yield* auth.service.authenticateFeverApiKey(apiKey);
            yield* syncRateLimit(
                context.env,
                `compat:fever:token:${authentication.tokenId}`,
            );
            const compat = yield* Compat;
            const reader = yield* Reader;
            const userId = authentication.user.id;
            const base: Record<string, unknown> = {
                api_version: 3,
                auth: 1,
                last_refreshed_on_time: yield* nowSeconds,
            };

            const wantsGroups = parameters.has('groups');
            const wantsFeeds = parameters.has('feeds');
            if (wantsGroups || wantsFeeds) {
                const subscriptions = yield* compat.listSubscriptions(userId);
                const groupedFeeds = feedsGroups(subscriptions);
                if (wantsGroups) {
                    const categories = yield* compat.listCategories(userId);
                    base.groups = categories.map((category) => ({
                        id: category.id,
                        title: category.name,
                    }));
                    base.feeds_groups = groupedFeeds;
                }
                if (wantsFeeds) {
                    base.feeds = subscriptions.map((subscription) => ({
                        id: subscription.feedId,
                        favicon_id: subscription.faviconUrl,
                        title: subscription.title,
                        url: subscription.feedUrl,
                        site_url: subscription.siteUrl,
                        is_spark: 0,
                        last_updated_on_time:
                            subscription.lastSuccessfulRefreshAt === null
                                ? 0
                                : Math.floor(
                                      subscription.lastSuccessfulRefreshAt /
                                          1_000,
                                  ),
                    }));
                    base.feeds_groups = groupedFeeds;
                }
            }

            if (parameters.has('items')) {
                const cursor = yield* decodeParameters(
                    parameters,
                    FeverItemsQuery,
                );
                const sinceId = cursor.since_id;
                const maxId = cursor.max_id === 0 ? undefined : cursor.max_id;
                if (sinceId !== undefined && maxId !== undefined) {
                    return yield* new ValidationError();
                }
                const page = yield* compat.listFeverItems(userId, {
                    ...(sinceId === undefined ? {} : { sinceId }),
                    ...(maxId === undefined ? {} : { maxId }),
                });
                base.items = page.entries.map(feverItem);
                base.total_items = page.total;
            }
            if (parameters.has('unread_item_ids')) {
                base.unread_item_ids = (yield* compat.listItemIds(
                    userId,
                    'unread',
                )).join(',');
            }
            if (parameters.has('saved_item_ids')) {
                base.saved_item_ids = (yield* compat.listItemIds(
                    userId,
                    'starred',
                )).join(',');
            }

            // Only single items can be marked. mark=feed and mark=group carry a
            // feed or group ID, which must not be read as an item ID.
            if (parameters.get('mark') === 'item') {
                const id = parseCompatibilityItemId(parameters.get('id') ?? '');
                const action = parameters.get('as') ?? '';
                if (id !== null) {
                    if (action === 'saved' || action === 'unsaved') {
                        yield* reader.setStarred(
                            userId,
                            id,
                            action === 'saved',
                        );
                    } else if (action === 'read' || action === 'unread') {
                        yield* reader.setRead(userId, id, action === 'read');
                    }
                }
            }

            return json(base);
        });

    for (const path of ['/api/fever', '/api/fever/']) {
        app.get(path, feverHandler);
        app.post(path, feverHandler);
    }
};
