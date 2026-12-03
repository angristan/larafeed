import {
    CategoryMutationResponse,
    CreateCategoryRequest,
    CreateSubscriptionRequest,
    CreateSubscriptionResponse,
    DeleteResourceResponse,
    DismissMovedFeedRequest,
    MoveSubscriptionRequest,
    MoveSubscriptionResponse,
    SubscriptionManagementResponse,
    SubscriptionMutationResponse,
    UpdateCategoryRequest,
    UpdateSubscriptionRequest,
} from '@shared/http';
import { Effect, Layer } from 'effect';
import type { Hono } from 'hono';
import { RateLimited } from '../errors';
import { faviconRefreshEnabled } from '../favicons/cron';
import { makeFaviconRuntime } from '../favicons/runtime';
import { makeFeedRefreshService } from '../feeds';
import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    requestLayer,
} from '../http/route';
import { SubscriptionConflict, SubscriptionFeedError } from './errors';
import {
    MAX_FILTER_REAPPLY_ENTRIES,
    type SubscriptionOptions,
    Subscriptions,
} from './service';

export interface SubscriptionRouteDependencies {
    readonly services?: (
        env: Env,
    ) => Layer.Layer<Subscriptions | Auth, unknown>;
}

const logFeedDiscoveryFailure = (rawUrl: string, error: unknown) =>
    Effect.sync(() => {
        let hostname = 'invalid';
        try {
            hostname = new URL(rawUrl).hostname;
        } catch {
            // The validated caller URL should always be absolute.
        }
        const field = (name: string): unknown =>
            typeof error === 'object' && error !== null
                ? Reflect.get(error, name)
                : undefined;
        console.warn({
            event: 'feed.discovery.failed',
            hostname,
            errorTag: field('_tag'),
            retryable: field('retryable'),
            status: field('status'),
            reason: field('reason'),
            timeoutMs: field('timeoutMs'),
            limitBytes: field('limitBytes'),
        });
    });

/**
 * The subscription service's options from the environment. Shared by the
 * session-authenticated management API, the Google Reader compatibility API
 * and MCP, so all of them apply the same discovery, persistence and limits.
 */
export const subscriptionOptions = (env: Env): SubscriptionOptions => {
    const feedService = makeFeedRefreshService();
    const favicon = faviconRefreshEnabled(env)
        ? makeFaviconRuntime(env).orchestrator
        : null;
    return {
        discoverFeeds: (url) =>
            feedService
                .discoverCandidates(url)
                .pipe(
                    Effect.tapError((error) =>
                        logFeedDiscoveryFailure(url, error),
                    ),
                ),
        feedAddLimiter: env.AUTH_RATE_LIMITER,
        ...(favicon === null
            ? {}
            : {
                  scheduleFavicon: (feedId: number) =>
                      favicon.scheduleFeed(feedId),
              }),
    };
};

const subscriptionServices = (env: Env) =>
    Subscriptions.layer(subscriptionOptions(env)).pipe(
        Layer.provideMerge(requestLayer(env)),
    );

const feedFailure = (error: SubscriptionFeedError): ApiFailure => {
    switch (error.reason) {
        case 'invalid_url':
            return {
                code: 'validation_error',
                message: 'Enter a valid public HTTP(S) feed or website URL',
                status: 400,
            };
        case 'unresolvable_host':
            return {
                code: 'validation_error',
                message:
                    'Could not resolve this hostname. Check the URL and try again',
                status: 400,
            };
        case 'feed_too_large':
            return {
                code: 'validation_error',
                message: 'The feed document is too large',
                status: 400,
            };
        case 'upstream_rate_limited':
            return {
                code: 'service_unavailable',
                message:
                    'The feed site is rate limiting requests. Try again later',
                status: 503,
            };
        case 'temporarily_unavailable':
            return {
                code: 'service_unavailable',
                message: 'Feed discovery is temporarily unavailable',
                status: 503,
            };
        case 'unsupported_feed':
            return {
                code: 'validation_error',
                message: 'No supported feed was found at this URL',
                status: 400,
            };
    }
};

const conflictMessage = (error: SubscriptionConflict): string => {
    switch (error.reason) {
        case 'category_in_use':
            return 'Move or remove feeds before deleting this category';
        case 'already_subscribed':
            return 'You are already subscribed to this feed';
        case 'same_feed':
            return 'This URL leads to the feed you already follow';
        case 'filter_rebuild_too_large':
            return `Filters can be changed for feeds with up to ${MAX_FILTER_REAPPLY_ENTRIES.toLocaleString('en-US')} existing entries`;
        default:
            return 'This change conflicts with existing data';
    }
};

const subscriptionFailure = (error: unknown): ApiFailure | undefined => {
    if (error instanceof SubscriptionFeedError) return feedFailure(error);
    if (error instanceof SubscriptionConflict) {
        return {
            code: 'conflict',
            message: conflictMessage(error),
            status: 409,
        };
    }
    if (error instanceof RateLimited) {
        return {
            code: 'rate_limited',
            message: 'Too many feed discovery requests',
            status: 429,
        };
    }
    return undefined;
};

const deleted = DeleteResourceResponse.make({ deleted: true });

export const registerSubscriptionRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: SubscriptionRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? subscriptionServices,
        maxBodyBytes: 64 * 1_024,
        failure: subscriptionFailure,
    });

    route.get(
        '/api/subscriptions/manage',
        { response: SubscriptionManagementResponse },
        ({ session }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.list(session.user.id),
            ),
    );

    route.post(
        '/api/subscriptions',
        {
            body: CreateSubscriptionRequest,
            response: CreateSubscriptionResponse,
        },
        ({ session, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions
                    .limitFeedAdd(session.user.id)
                    .pipe(
                        Effect.andThen(() =>
                            subscriptions.createSubscription(
                                session.user.id,
                                body,
                            ),
                        ),
                    ),
            ),
    );

    route.patch(
        '/api/subscriptions/:feedId',
        {
            ids: ['feedId'],
            body: UpdateSubscriptionRequest,
            response: SubscriptionMutationResponse,
        },
        ({ session, ids, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.updateSubscription(
                    session.user.id,
                    ids.feedId,
                    body,
                ),
            ),
    );

    route.post(
        '/api/subscriptions/:feedId/move',
        {
            ids: ['feedId'],
            body: MoveSubscriptionRequest,
            response: MoveSubscriptionResponse,
        },
        ({ session, ids, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions
                    .limitFeedAdd(session.user.id)
                    .pipe(
                        Effect.andThen(() =>
                            subscriptions.moveSubscription(
                                session.user.id,
                                ids.feedId,
                                body.feedUrl,
                            ),
                        ),
                    ),
            ),
    );

    route.post(
        '/api/subscriptions/:feedId/moved/dismiss',
        {
            ids: ['feedId'],
            body: DismissMovedFeedRequest,
            response: SubscriptionMutationResponse,
        },
        ({ session, ids, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.dismissMovedFeed(
                    session.user.id,
                    ids.feedId,
                    body.movedToUrl,
                ),
            ),
    );

    route.delete(
        '/api/subscriptions/:feedId',
        { ids: ['feedId'], response: DeleteResourceResponse },
        ({ session, ids }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.unsubscribe(session.user.id, ids.feedId),
            ).pipe(Effect.as(deleted)),
    );

    route.post(
        '/api/categories',
        { body: CreateCategoryRequest, response: CategoryMutationResponse },
        ({ session, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.createCategory(session.user.id, body.name),
            ),
    );

    route.patch(
        '/api/categories/:categoryId',
        {
            ids: ['categoryId'],
            body: UpdateCategoryRequest,
            response: CategoryMutationResponse,
        },
        ({ session, ids, body }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.updateCategory(
                    session.user.id,
                    ids.categoryId,
                    body.name,
                ),
            ),
    );

    route.delete(
        '/api/categories/:categoryId',
        { ids: ['categoryId'], response: DeleteResourceResponse },
        ({ session, ids }) =>
            Subscriptions.use((subscriptions) =>
                subscriptions.deleteCategory(session.user.id, ids.categoryId),
            ).pipe(Effect.as(deleted)),
    );

    return app;
};
