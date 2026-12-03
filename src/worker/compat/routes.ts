import { Clock, Effect, Layer } from 'effect';
import type { Context, Hono } from 'hono';

import type { AppTokenAuthenticationResult } from '../auth/service';
import { RateLimited, StorageError, ValidationError } from '../errors';
import {
    isRequestBodyTooLarge,
    type RequestBodyError,
    readBoundedRequestBody,
} from '../http/request-body';
import { Auth, requestLayer, runRequest } from '../http/route';
import { Reader } from '../reader/service';
import { subscriptionOptions } from '../subscriptions/routes';
import { Subscriptions } from '../subscriptions/service';
import {
    feverItem,
    googleEntry,
    googleReadingList,
    googleSubscription,
    googleTags,
    parseCompatibilityItemId,
} from './protocol';
import {
    Compat,
    MAX_COMPAT_ITEM_IDS,
    MAX_GOOGLE_CONTENT_ITEMS,
} from './repository';

// A NetNewsWire edit-tag request carries up to 1,000 long-form item IDs of
// about 50 bytes each, more when the client percent-encodes them.
const MAX_FORM_BYTES = 128 * 1_024;
// NetNewsWire sends article state changes in groups of up to 1,000.
const MAX_EDIT_TAG_ITEMS = 1_000;
const MAX_URL_BYTES = 16 * 1_024;
const GOOGLE_ROOT = '/api/reader/reader/api/0';
const NO_STORE = 'no-store';

type CompatibilityContext = Context<{ Bindings: Env }>;

type CompatibilityServices = Compat | Reader | Subscriptions | Auth;

type CompatibilityRateLimit = (
    env: Env,
    key: string,
) => Effect.Effect<void, RateLimited | StorageError>;

export interface CompatibilityRouteDependencies {
    readonly services?: (
        env: Env,
    ) => Layer.Layer<CompatibilityServices, unknown>;
    readonly loginRateLimit?: CompatibilityRateLimit;
    readonly syncRateLimit?: CompatibilityRateLimit;
}

export const compatibilityServices = (env: Env) =>
    Layer.mergeAll(
        Compat.layer,
        Reader.layer({ proxyImages: false }),
        Subscriptions.layer(subscriptionOptions(env)),
    ).pipe(Layer.provideMerge(requestLayer(env)));

const applyRateLimit = (
    limiter: RateLimit,
    key: string,
): ReturnType<CompatibilityRateLimit> =>
    Effect.tryPromise({
        try: () => limiter.limit({ key }),
        catch: (cause) => new StorageError({ cause }),
    }).pipe(
        Effect.flatMap((outcome) =>
            outcome.success ? Effect.void : Effect.fail(new RateLimited()),
        ),
    );

const defaultLoginRateLimit: CompatibilityRateLimit = (env, key) =>
    applyRateLimit(env.AUTH_RATE_LIMITER, key);

const defaultSyncRateLimit: CompatibilityRateLimit = (env, key) =>
    applyRateLimit(env.COMPAT_RATE_LIMITER, key);

const headers = (contentType: string): Headers =>
    new Headers({ 'cache-control': NO_STORE, 'content-type': contentType });
const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: headers('application/json; charset=UTF-8'),
    });
const text = (body: string, status = 200): Response =>
    new Response(body, {
        status,
        headers: headers('text/plain; charset=UTF-8'),
    });
const errorTag = (error: unknown): string | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    const tag = Reflect.get(error, '_tag');
    return typeof tag === 'string' ? tag : undefined;
};
const googleFailure = (
    error: unknown,
    authenticationError: string,
): Response => {
    if (isRequestBodyTooLarge(error)) return text('Error=BadRequest\n', 413);

    switch (errorTag(error)) {
        case 'AuthenticationFailed':
            return text(`Error=${authenticationError}\n`, 403);
        case 'ValidationError':
        case 'SubscriptionFeedError':
            return text('Error=BadRequest\n', 400);
        case 'NotFound':
            return text('Error=NotFound\n', 404);
        case 'RateLimited':
            return text('Error=RateLimited\n', 429);
        case 'AuthStorageError':
        case 'StorageError':
            return text('Error=ServiceUnavailable\n', 503);
        default:
            return text('Error=InternalServerError\n', 500);
    }
};

const runGoogle = (
    request: Request,
    program: Effect.Effect<Response, unknown>,
    authenticationError = 'InvalidAuthToken',
): Promise<Response> =>
    runRequest(request, program, (error) =>
        googleFailure(error, authenticationError),
    );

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
        case 'AuthStorageError':
        case 'StorageError':
            return json({ api_version: 3, auth: 0 }, 503);
        // Marking an item that is gone still succeeds.
        case 'NotFound':
            return json({ api_version: 3, auth: 1 });
        default:
            return json({ api_version: 3, auth: 0 }, 500);
    }
};

const readForm = (
    request: Request,
): Effect.Effect<URLSearchParams, ValidationError | RequestBodyError> => {
    const mediaType =
        request.headers
            .get('content-type')
            ?.split(';', 1)[0]
            ?.trim()
            .toLowerCase() ?? '';
    if (mediaType !== '' && mediaType !== 'application/x-www-form-urlencoded') {
        return Effect.fail(new ValidationError());
    }

    return readBoundedRequestBody(request, MAX_FORM_BYTES).pipe(
        Effect.mapError((error) =>
            isRequestBodyTooLarge(error) ? error : new ValidationError(),
        ),
        Effect.flatMap((body) =>
            Effect.try({
                try: () =>
                    new URLSearchParams(
                        new TextDecoder('utf-8', { fatal: true }).decode(body),
                    ),
                catch: () => new ValidationError(),
            }),
        ),
    );
};

const requestParameters = (
    request: Request,
): Effect.Effect<URLSearchParams, ValidationError | RequestBodyError> =>
    Effect.gen(function* () {
        if (new TextEncoder().encode(request.url).byteLength > MAX_URL_BYTES) {
            return yield* Effect.fail(new ValidationError());
        }
        const parameters = new URLSearchParams(new URL(request.url).search);
        if (request.method === 'POST') {
            const form = yield* readForm(request);
            for (const [key, value] of form) parameters.append(key, value);
        }
        return parameters;
    });

const requiredValue = (
    parameters: URLSearchParams,
    key: string,
    maximum = 2_048,
): Effect.Effect<string, ValidationError> => {
    const value = parameters.get(key);
    return value !== null && value.length > 0 && value.length <= maximum
        ? Effect.succeed(value)
        : Effect.fail(new ValidationError());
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

const parseBoundedInt = (
    value: string | null,
    maximum: number,
    allowZero = false,
): Effect.Effect<number | undefined, ValidationError> => {
    if (value === null) return Effect.succeed(undefined);
    if (!/^\d+$/u.test(value)) {
        return Effect.fail(new ValidationError());
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) &&
        parsed <= maximum &&
        (allowZero ? parsed >= 0 : parsed > 0)
        ? Effect.succeed(parsed)
        : Effect.fail(new ValidationError());
};

const MAX_FEED_URL_LENGTH = 2_048;
const MAX_CATEGORY_NAME_LENGTH = 255;
const DEFAULT_GOOGLE_CATEGORY = 'Uncategorized';

type GoogleFeedStream =
    | { readonly kind: 'id'; readonly feedId: number }
    | { readonly kind: 'url'; readonly url: string };

/** Parses `feed/<id>` (as listed by Larafeed) or `feed/<url>` (as sent by clients). */
const parseGoogleFeedStream = (
    value: string | null,
): Effect.Effect<GoogleFeedStream, ValidationError> => {
    if (value === null || !value.startsWith('feed/')) {
        return Effect.fail(new ValidationError());
    }
    const target = value.slice('feed/'.length).trim();
    if (target.length === 0 || target.length > MAX_FEED_URL_LENGTH) {
        return Effect.fail(new ValidationError());
    }
    if (/^\d+$/u.test(target)) {
        const feedId = Number(target);
        return Number.isSafeInteger(feedId) && feedId > 0
            ? Effect.succeed({ kind: 'id', feedId })
            : Effect.fail(new ValidationError());
    }
    return Effect.succeed({ kind: 'url', url: target });
};

/**
 * Parses `user/-/label/<name>` or `user/<id>/label/<name>`. Absent values and
 * other tags (such as `user/-/state/...`) yield undefined and are ignored.
 */
const parseGoogleLabel = (
    value: string | null,
): Effect.Effect<string | undefined, ValidationError> => {
    if (value === null) return Effect.succeed(undefined);
    const match = /^user\/(?:-|\d+)\/label\/(.*)$/u.exec(value);
    if (match === null) return Effect.succeed(undefined);
    const name = match[1]?.trim() ?? '';
    return name.length > 0 && name.length <= MAX_CATEGORY_NAME_LENGTH
        ? Effect.succeed(name)
        : Effect.fail(new ValidationError());
};

const parseGoogleTitle = (
    value: string | null,
): Effect.Effect<string | undefined, ValidationError> => {
    if (value === null) return Effect.succeed(undefined);
    const title = value.trim();
    return title.length <= MAX_CATEGORY_NAME_LENGTH
        ? Effect.succeed(title)
        : Effect.fail(new ValidationError());
};

const remoteIp = (context: CompatibilityContext): string =>
    context.req.header('CF-Connecting-IP') ?? 'local-development';

const preAuthenticationRateLimitKey = (
    context: CompatibilityContext,
    protocol: 'fever' | 'google',
): string => `compat:${protocol}:pre-auth:${remoteIp(context)}`;

const googleCredential = (
    context: CompatibilityContext,
): Effect.Effect<string, never> | null => {
    const authorization = context.req.header('Authorization');
    if (authorization === undefined) return null;
    const match = /^GoogleLogin auth=([^\s]{1,2048})$/u.exec(authorization);
    return match?.[1] === undefined ? null : Effect.succeed(match[1]);
};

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

export const registerCompatibilityRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: CompatibilityRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const services = dependencies.services ?? compatibilityServices;
    const loginRateLimit = dependencies.loginRateLimit ?? defaultLoginRateLimit;
    const syncRateLimit = dependencies.syncRateLimit ?? defaultSyncRateLimit;
    const nowSeconds = Clock.currentTimeMillis.pipe(
        Effect.map((now) => Math.floor(now / 1_000)),
    );

    app.post('/api/reader/accounts/ClientLogin', (context) =>
        runGoogle(
            context.req.raw,
            Effect.gen(function* () {
                yield* loginRateLimit(
                    context.env,
                    preAuthenticationRateLimitKey(context, 'google'),
                );
                const form = yield* requestParameters(context.req.raw);
                const username = yield* requiredValue(form, 'Email', 100);
                const plaintextToken = yield* requiredValue(form, 'Passwd');
                const auth = yield* Auth.pipe(
                    Effect.provide(services(context.env)),
                );
                yield* auth.service.authenticateAppToken({
                    username,
                    plaintextToken,
                    requiredScope: 'google-reader',
                });
                return text(
                    `SID=${plaintextToken}\nLSID=${plaintextToken}\nAuth=${plaintextToken}\n`,
                );
            }),
            'BadAuthentication',
        ),
    );

    const protectedGoogle = (
        context: CompatibilityContext,
        operation: (
            authentication: AppTokenAuthenticationResult,
            credential: string,
        ) => Effect.Effect<Response, unknown, CompatibilityServices>,
    ): Promise<Response> =>
        runGoogle(
            context.req.raw,
            Effect.gen(function* () {
                yield* syncRateLimit(
                    context.env,
                    preAuthenticationRateLimitKey(context, 'google'),
                );
                const credential = googleCredential(context);
                if (credential === null) {
                    return text('Error=AuthRequired\n', 401);
                }
                return yield* Effect.gen(function* () {
                    const plaintextToken = yield* credential;
                    const auth = yield* Auth;
                    const authentication =
                        yield* auth.service.authenticateAppTokenCredential({
                            plaintextToken,
                            requiredScope: 'google-reader',
                        });
                    yield* syncRateLimit(
                        context.env,
                        `compat:google:token:${authentication.tokenId}`,
                    );
                    return yield* operation(authentication, plaintextToken);
                }).pipe(Effect.provide(services(context.env)));
            }),
        );

    app.get(`${GOOGLE_ROOT}/user-info`, (context) =>
        protectedGoogle(context, (authentication) =>
            Compat.use((compat) =>
                compat.getProfile(authentication.user.id),
            ).pipe(
                Effect.map((profile) =>
                    json({
                        userId: String(profile.id),
                        userName: profile.displayName,
                        userEmail: profile.email,
                        userProfileId: String(profile.id),
                    }),
                ),
            ),
        ),
    );

    app.get(`${GOOGLE_ROOT}/token`, (context) =>
        protectedGoogle(context, (_authentication, credential) =>
            Effect.succeed(text(credential)),
        ),
    );

    app.get(`${GOOGLE_ROOT}/subscription/list`, (context) =>
        protectedGoogle(context, (authentication) =>
            Compat.use((compat) =>
                compat.listSubscriptions(authentication.user.id),
            ).pipe(
                Effect.map((subscriptions) =>
                    json({
                        subscriptions: subscriptions.map((subscription) =>
                            googleSubscription(
                                authentication.user.id,
                                subscription,
                            ),
                        ),
                    }),
                ),
            ),
        ),
    );

    app.get(`${GOOGLE_ROOT}/tag/list`, (context) =>
        protectedGoogle(context, (authentication) =>
            Compat.use((compat) =>
                compat.listCategories(authentication.user.id),
            ).pipe(
                Effect.map((categories) =>
                    json({
                        tags: googleTags(authentication.user.id, categories),
                    }),
                ),
            ),
        ),
    );

    /** The user's subscription for a stream, or null when not followed. */
    const findSubscribed = (userId: number, stream: GoogleFeedStream) =>
        Subscriptions.use((subscriptions) =>
            subscriptions.findSubscribedFeed(
                userId,
                stream.kind === 'id'
                    ? { feedId: stream.feedId }
                    : { feedUrl: stream.url },
            ),
        );

    /** Subscribes (idempotently) under the feed-add rate limit. */
    const subscribeGoogle = (
        userId: number,
        feedUrl: string,
        categoryName: string | undefined,
    ) =>
        Effect.gen(function* () {
            const subscriptions = yield* Subscriptions;
            yield* subscriptions.limitFeedAdd(userId);
            const outcome = yield* subscriptions.subscribeFirstCandidate(
                userId,
                {
                    feedUrl,
                    categoryName: categoryName ?? DEFAULT_GOOGLE_CATEGORY,
                },
            );
            return outcome.feedId;
        });

    const notFound = () => text('Error=NotFound\n', 404);

    app.post(`${GOOGLE_ROOT}/subscription/quickadd`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const userId = authentication.user.id;
                const form = yield* requestParameters(context.req.raw);
                const query = yield* requiredValue(
                    form,
                    'quickadd',
                    MAX_FEED_URL_LENGTH,
                );
                // Some clients send the stream id rather than the bare URL.
                const feedUrl = query.startsWith('feed/')
                    ? query.slice('feed/'.length)
                    : query;
                const feedId = yield* subscribeGoogle(
                    userId,
                    feedUrl,
                    undefined,
                );
                const subscription = yield* findSubscribed(userId, {
                    kind: 'id',
                    feedId,
                });
                return json({
                    numResults: 1,
                    query,
                    streamId: `feed/${feedId}`,
                    ...(subscription === null
                        ? {}
                        : {
                              streamName:
                                  subscription.customFeedName ??
                                  subscription.feedName,
                          }),
                });
            }),
        ),
    );

    app.post(`${GOOGLE_ROOT}/subscription/edit`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const userId = authentication.user.id;
                const subscriptions = yield* Subscriptions;
                const form = yield* requestParameters(context.req.raw);
                const action = form.get('ac');
                const stream = yield* parseGoogleFeedStream(form.get('s'));
                const title = yield* parseGoogleTitle(form.get('t'));
                const addLabel = yield* parseGoogleLabel(form.get('a'));
                const removeLabel = yield* parseGoogleLabel(form.get('r'));
                const customFeedName =
                    title === undefined
                        ? {}
                        : { customFeedName: title === '' ? null : title };

                switch (action) {
                    case 'subscribe': {
                        const existing = yield* findSubscribed(userId, stream);
                        let feedId: number;
                        if (existing !== null) {
                            feedId = existing.feedId;
                        } else if (stream.kind === 'url') {
                            feedId = yield* subscribeGoogle(
                                userId,
                                stream.url,
                                addLabel,
                            );
                        } else {
                            return yield* new ValidationError();
                        }
                        // Applies to new and existing subscriptions alike, so
                        // repeating the call converges on the same state.
                        yield* subscriptions.editSubscription(userId, feedId, {
                            ...(addLabel === undefined
                                ? {}
                                : { categoryName: addLabel }),
                            ...customFeedName,
                        });
                        return text('OK');
                    }
                    case 'unsubscribe': {
                        const existing = yield* findSubscribed(userId, stream);
                        // Unsubscribing is idempotent: the goal state is "not
                        // followed", so a feed that is already gone (removed
                        // in the web app, or by a concurrent request between
                        // the lookup and the delete) still answers OK. Clients
                        // then drop their local copy instead of erroring.
                        if (existing === null) return text('OK');
                        yield* subscriptions
                            .unsubscribe(userId, existing.feedId)
                            .pipe(
                                Effect.catchTag('NotFound', () => Effect.void),
                            );
                        return text('OK');
                    }
                    case 'edit': {
                        const existing = yield* findSubscribed(userId, stream);
                        if (existing === null) return notFound();
                        // A feed lives in exactly one category; removing its
                        // label without adding another moves it to the default.
                        const categoryName =
                            addLabel ??
                            (removeLabel !== undefined &&
                            removeLabel.toLowerCase() ===
                                existing.categoryName.toLowerCase()
                                ? DEFAULT_GOOGLE_CATEGORY
                                : undefined);
                        yield* subscriptions.editSubscription(
                            userId,
                            existing.feedId,
                            {
                                ...(categoryName === undefined
                                    ? {}
                                    : { categoryName }),
                                ...customFeedName,
                            },
                        );
                        return text('OK');
                    }
                    default:
                        return yield* new ValidationError();
                }
            }),
        ),
    );

    app.get(`${GOOGLE_ROOT}/stream/items/ids`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const search = yield* requestParameters(context.req.raw);
                const requestedLimit =
                    (yield* parseBoundedInt(
                        search.get('n'),
                        MAX_COMPAT_ITEM_IDS,
                    )) ?? MAX_COMPAT_ITEM_IDS;
                const filter =
                    search.get('s') === 'user/-/state/com.google/starred'
                        ? 'starred'
                        : search.get('xt') === 'user/-/state/com.google/read'
                          ? 'unread'
                          : 'all';
                // `ot` and `nt` are Unix seconds bounding when Larafeed
                // fetched the item. Both seconds are included.
                const maximumSeconds = Math.floor(
                    Number.MAX_SAFE_INTEGER / 1_000,
                );
                const oldest = yield* parseBoundedInt(
                    search.get('ot'),
                    maximumSeconds - 1,
                    true,
                );
                const newest = yield* parseBoundedInt(
                    search.get('nt'),
                    maximumSeconds - 1,
                    true,
                );
                const compat = yield* Compat;
                const ids = yield* compat.listItemIds(
                    authentication.user.id,
                    filter,
                    requestedLimit,
                    {
                        ...(oldest === undefined
                            ? {}
                            : { createdFrom: oldest * 1_000 }),
                        ...(newest === undefined
                            ? {}
                            : { createdBefore: (newest + 1) * 1_000 }),
                    },
                );
                return json({
                    itemRefs: ids.map((id) => ({ id: String(id) })),
                });
            }),
        ),
    );

    app.post(`${GOOGLE_ROOT}/stream/items/contents`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const form = yield* requestParameters(context.req.raw);
                const values = form.getAll('i');
                if (values.length > MAX_GOOGLE_CONTENT_ITEMS) {
                    return yield* new ValidationError();
                }
                const ids = values.flatMap((value) => {
                    const id = parseCompatibilityItemId(value);
                    return id === null ? [] : [id];
                });
                const compat = yield* Compat;
                const entries = yield* compat.findEntries(
                    authentication.user.id,
                    ids,
                );
                return json({
                    id: googleReadingList(authentication.user.id),
                    items: entries.map((entry) =>
                        googleEntry(authentication.user.id, entry),
                    ),
                    updated: yield* nowSeconds,
                });
            }),
        ),
    );

    app.post(`${GOOGLE_ROOT}/edit-tag`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const form = yield* requestParameters(context.req.raw);
                // Clients send many items and may add and remove tags in one
                // request: every `i` gets every `a` and `r` change.
                const values = form.getAll('i');
                if (values.length === 0 || values.length > MAX_EDIT_TAG_ITEMS) {
                    return yield* new ValidationError();
                }
                const ids: number[] = [];
                for (const value of values) {
                    const id = parseCompatibilityItemId(value);
                    if (id === null) return yield* new ValidationError();
                    ids.push(id);
                }
                const changes = [
                    ...form.getAll('a').map((tag) => ({ tag, desired: true })),
                    ...form.getAll('r').map((tag) => ({ tag, desired: false })),
                ];
                const reader = yield* Reader;
                const userId = authentication.user.id;
                for (const { tag, desired } of changes) {
                    if (tag.endsWith('/read')) {
                        yield* reader.changeEntries(userId, ids, {
                            read: desired,
                        });
                    } else if (tag.endsWith('/starred')) {
                        yield* reader.changeEntries(userId, ids, {
                            starred: desired,
                        });
                    }
                }
                return text('OK');
            }),
        ),
    );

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
                const apiKey = yield* requiredValue(parameters, 'api_key', 32);
                return yield* feverResponse(context, parameters, apiKey).pipe(
                    Effect.provide(services(context.env)),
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
                const sinceId = yield* parseBoundedInt(
                    parameters.get('since_id'),
                    Number.MAX_SAFE_INTEGER,
                    true,
                );
                const parsedMaxId = yield* parseBoundedInt(
                    parameters.get('max_id'),
                    Number.MAX_SAFE_INTEGER,
                    true,
                );
                const maxId = parsedMaxId === 0 ? undefined : parsedMaxId;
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

            if (parameters.get('mark') !== null) {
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

    return app;
};
