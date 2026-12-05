import { Effect, Schema, SchemaGetter, SchemaIssue } from 'effect';
import type { Hono } from 'hono';

import type { AppTokenAuthenticationResult } from '../auth/service';
import { errorTag, ValidationError } from '../errors';
import { isRequestBodyTooLarge } from '../http/request-body';
import { Auth, runRequest } from '../http/route';
import { Reader } from '../reader/service';
import { Subscriptions } from '../subscriptions/service';
import {
    type CompatibilityContext,
    type CompatibilityRouteOptions,
    type CompatibilityServices,
    decodeParameters,
    IntFromDigits,
    json,
    preAuthenticationRateLimitKey,
    requestParameters,
    text,
} from './http';
import {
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

// NetNewsWire sends article state changes in groups of up to 1,000.
const MAX_EDIT_TAG_ITEMS = 1_000;
const GOOGLE_ROOT = '/api/reader/reader/api/0';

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

const MAX_FEED_URL_LENGTH = 2_048;
const MAX_CATEGORY_NAME_LENGTH = 255;
const DEFAULT_GOOGLE_CATEGORY = 'Uncategorized';

// `ot` and `nt` are seconds that must still fit in milliseconds.
const MAX_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);

const GoogleFeedStream = Schema.Union([
    Schema.Struct({ kind: Schema.Literal('id'), feedId: Schema.Number }),
    Schema.Struct({ kind: Schema.Literal('url'), url: Schema.String }),
]);

type GoogleFeedStream = typeof GoogleFeedStream.Type;

/** Parses `feed/<id>` (as listed by Larafeed) or `feed/<url>` (as sent by clients). */
const parseGoogleFeedStream = (value: string): GoogleFeedStream | null => {
    if (!value.startsWith('feed/')) return null;
    const target = value.slice('feed/'.length).trim();
    if (target.length === 0 || target.length > MAX_FEED_URL_LENGTH) {
        return null;
    }
    if (/^\d+$/u.test(target)) {
        const feedId = Number(target);
        return Number.isSafeInteger(feedId) && feedId > 0
            ? { kind: 'id', feedId }
            : null;
    }
    return { kind: 'url', url: target };
};

const GoogleFeedStreamId = Schema.String.pipe(
    Schema.decodeTo(GoogleFeedStream, {
        decode: SchemaGetter.transformOrFail((value) => {
            const stream = parseGoogleFeedStream(value);
            return stream === null
                ? Effect.fail(new SchemaIssue.InvalidValue())
                : Effect.succeed(stream);
        }),
        encode: SchemaGetter.forbidden(() => 'stream IDs are only decoded'),
    }),
);

/**
 * Decodes `user/-/label/<name>` or `user/<id>/label/<name>` to the name.
 * Other tags (such as `user/-/state/...`) decode to undefined and are ignored.
 */
const GoogleLabel = Schema.String.pipe(
    Schema.decodeTo(
        Schema.UndefinedOr(
            Schema.String.check(
                Schema.isLengthBetween(1, MAX_CATEGORY_NAME_LENGTH),
            ),
        ),
        {
            decode: SchemaGetter.transform((value) =>
                /^user\/(?:-|\d+)\/label\/(.*)$/u.exec(value)?.[1]?.trim(),
            ),
            encode: SchemaGetter.forbidden(() => 'labels are only decoded'),
        },
    ),
);

const ClientLoginForm = Schema.Struct({
    Email: Schema.String.check(Schema.isLengthBetween(1, 100)),
    Passwd: Schema.String.check(Schema.isLengthBetween(1, 2_048)),
});

const QuickAddForm = Schema.Struct({
    quickadd: Schema.String.check(
        Schema.isLengthBetween(1, MAX_FEED_URL_LENGTH),
    ),
});

const SubscriptionEditForm = Schema.Struct({
    ac: Schema.Literals(['subscribe', 'unsubscribe', 'edit']),
    s: GoogleFeedStreamId,
    t: Schema.optionalKey(
        Schema.Trim.check(Schema.isMaxLength(MAX_CATEGORY_NAME_LENGTH)),
    ),
    a: Schema.optionalKey(GoogleLabel),
    r: Schema.optionalKey(GoogleLabel),
});

const ItemIdsQuery = Schema.Struct({
    n: Schema.optionalKey(IntFromDigits(1, MAX_COMPAT_ITEM_IDS)),
    s: Schema.optionalKey(Schema.String),
    xt: Schema.optionalKey(Schema.String),
    // Unix seconds bounding when Larafeed fetched the item. Both seconds are
    // included.
    ot: Schema.optionalKey(IntFromDigits(0, MAX_SECONDS - 1)),
    nt: Schema.optionalKey(IntFromDigits(0, MAX_SECONDS - 1)),
});

const googleCredential = (
    context: CompatibilityContext,
): Effect.Effect<string, never> | null => {
    const authorization = context.req.header('Authorization');
    if (authorization === undefined) return null;
    const match = /^GoogleLogin auth=([^\s]{1,2048})$/u.exec(authorization);
    return match?.[1] === undefined ? null : Effect.succeed(match[1]);
};

export const registerGoogleReaderRoutes = (
    app: Hono<{ Bindings: Env }>,
    {
        provideServices,
        loginRateLimit,
        syncRateLimit,
        nowSeconds,
    }: CompatibilityRouteOptions,
): void => {
    app.post('/api/reader/accounts/ClientLogin', (context) =>
        runGoogle(
            context.req.raw,
            Effect.gen(function* () {
                yield* loginRateLimit(
                    context.env,
                    preAuthenticationRateLimitKey(context, 'google'),
                );
                const { Email: username, Passwd: plaintextToken } =
                    yield* decodeParameters(
                        yield* requestParameters(context.req.raw),
                        ClientLoginForm,
                    );
                const auth = yield* Auth.pipe(provideServices(context.env));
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
                }).pipe(provideServices(context.env));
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
                const { quickadd: query } = yield* decodeParameters(
                    yield* requestParameters(context.req.raw),
                    QuickAddForm,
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
                const {
                    ac: action,
                    s: stream,
                    t: title,
                    a: addLabel,
                    r: removeLabel,
                } = yield* decodeParameters(
                    yield* requestParameters(context.req.raw),
                    SubscriptionEditForm,
                );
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
                }
            }),
        ),
    );

    app.get(`${GOOGLE_ROOT}/stream/items/ids`, (context) =>
        protectedGoogle(context, (authentication) =>
            Effect.gen(function* () {
                const query = yield* decodeParameters(
                    yield* requestParameters(context.req.raw),
                    ItemIdsQuery,
                );
                const filter =
                    query.s === 'user/-/state/com.google/starred'
                        ? 'starred'
                        : query.xt === 'user/-/state/com.google/read'
                          ? 'unread'
                          : 'all';
                const compat = yield* Compat;
                const ids = yield* compat.listItemIds(
                    authentication.user.id,
                    filter,
                    query.n ?? MAX_COMPAT_ITEM_IDS,
                    {
                        ...(query.ot === undefined
                            ? {}
                            : { createdFrom: query.ot * 1_000 }),
                        ...(query.nt === undefined
                            ? {}
                            : { createdBefore: (query.nt + 1) * 1_000 }),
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
                        yield* reader.setReadMany(userId, ids, desired);
                    } else if (tag.endsWith('/starred')) {
                        yield* reader.setStarredMany(userId, ids, desired);
                    }
                }
                return text('OK');
            }),
        ),
    );
};
