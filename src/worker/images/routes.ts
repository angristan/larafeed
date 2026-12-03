import { Context, Effect, Layer, Option } from 'effect';
import type { Hono, Context as HonoContext } from 'hono';
import { getCookie } from 'hono/cookie';

import type { AuthenticatedSession } from '../auth/service';
import {
    type FullContentRepository,
    type FullContentStore,
    makeFullContentRepository,
    makeKvFullContentStore,
} from '../fullcontent';
import { reportUnexpectedHttpError } from '../http/failures';
import { Auth, requestLayer, runRequest, servicesPerEnv } from '../http/route';
import { makeD1 } from '../infrastructure/d1';
import { findArticleImageSource, MAX_ARTICLE_IMAGES } from './article';
import { ImageSources } from './repository';
import {
    type FeedImagePreset,
    type ImageFetchAdmission,
    ImageFetchNotAdmitted,
    makeImageService,
} from './service';

const PRIVATE_IMAGE_HEADERS = {
    'cache-control': 'private, no-store',
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
} as const;
const ARTICLE_IMAGE_CACHE_CONTROL = 'private, max-age=86400';

// Fixed transparent PNG. Upstream failures never disclose source details.
const PLACEHOLDER_BYTES = Uint8Array.from(
    atob(
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    ),
    (character) => character.charCodeAt(0),
);

export const imagesEnabled = (env: Pick<Env, 'IMAGES_ENABLED'>): boolean =>
    env.IMAGES_ENABLED === 'true';

export const imageRateLimitKey = (userId: number): string => `image:${userId}`;

/** Fetches, transforms and caches images. */
export class ImageProxy extends Context.Service<
    ImageProxy,
    ReturnType<typeof makeImageService>
>()('larafeed/ImageProxy') {
    static readonly layer = (env: Env) =>
        Layer.effect(
            ImageProxy,
            Effect.gen(function* () {
                if (!imagesEnabled(env))
                    return yield* Effect.fail(new Error('Images are disabled'));
                const images = env.IMAGES as ImagesBinding | undefined;
                if (images === undefined)
                    return yield* Effect.fail(
                        new Error('IMAGES binding is unavailable'),
                    );
                const auth = yield* Auth;
                return makeImageService({
                    images,
                    cache: (
                        caches as CacheStorage & { readonly default: Cache }
                    ).default,
                    cacheOrigin: auth.config.origin,
                });
            }),
        );
}

/** Limits the image fetches of each user. */
export class ImageRateLimiter extends Context.Service<
    ImageRateLimiter,
    Pick<RateLimit, 'limit'>
>()('larafeed/ImageRateLimiter') {}

/** Stored full content; present only when its KV namespace is bound. */
export class ArticleFullContent extends Context.Service<
    ArticleFullContent,
    {
        readonly repository: FullContentRepository;
        readonly store: FullContentStore;
    }
>()('larafeed/ArticleFullContent') {}

const imageServices = (env: Env) => {
    const kv = env.FULL_CONTENT_KV as KVNamespace | undefined;
    return Layer.mergeAll(
        ImageSources.layer,
        ImageProxy.layer(env),
        Layer.succeed(ImageRateLimiter, env.IMAGE_RATE_LIMITER),
        kv === undefined
            ? Layer.empty
            : Layer.sync(ArticleFullContent, () => ({
                  repository: makeFullContentRepository(makeD1(env.DB)),
                  store: makeKvFullContentStore(kv),
              })),
    ).pipe(Layer.provideMerge(requestLayer(env)));
};

type ImageRouteServices = ImageSources | ImageProxy | ImageRateLimiter | Auth;

export interface ImageRouteDependencies {
    /**
     * Replaces the services built from `env`. The full-content route also
     * reads ArticleFullContent when the layer provides it.
     */
    readonly services?: (env: Env) => Layer.Layer<ImageRouteServices, unknown>;
}

const placeholderResponse = (): Response =>
    new Response(PLACEHOLDER_BYTES, {
        status: 200,
        headers: {
            ...PRIVATE_IMAGE_HEADERS,
            'content-length': String(PLACEHOLDER_BYTES.byteLength),
            'content-type': 'image/png',
        },
    });

// A non-success response activates FeedFavicon's existing RSS fallback.
const unavailableFeedImageResponse = (): Response =>
    new Response(null, {
        status: 404,
        headers: PRIVATE_IMAGE_HEADERS,
    });

const jsonError = (status: number, code: string, message: string): Response =>
    new Response(JSON.stringify({ error: { code, message } }), {
        status,
        headers: {
            ...PRIVATE_IMAGE_HEADERS,
            'content-type': 'application/json; charset=UTF-8',
        },
    });

const notFound = () => jsonError(404, 'not_found', 'Not found');

const errorResponse = (error: unknown): Response =>
    typeof error === 'object' &&
    error !== null &&
    Reflect.get(error, '_tag') === 'Unauthenticated'
        ? jsonError(401, 'unauthenticated', 'Authentication required')
        : jsonError(503, 'service_unavailable', 'Service unavailable');

const notAdmittedResponse = (error: ImageFetchNotAdmitted): Response => {
    if (error.reason === 'rate_limited') {
        return jsonError(429, 'rate_limited', 'Too many requests');
    }
    reportUnexpectedHttpError(error.cause);
    return jsonError(503, 'service_unavailable', 'Service unavailable');
};

const parsePositiveId = (value: string, maximum = Number.MAX_SAFE_INTEGER) => {
    if (!/^[1-9]\d*$/u.test(value)) return null;
    const id = Number(value);
    return Number.isSafeInteger(id) && id <= maximum ? id : null;
};

const parsePreset = (value: string): FeedImagePreset | null =>
    value === 'small' || value === 'medium' ? value : null;

const transformedResponse = (
    source: Response,
    options: {
        readonly cacheControl?: string;
        readonly unavailable?: () => Response;
    } = {},
): Response => {
    const contentType = source.headers.get('content-type');
    if (
        source.body === null ||
        contentType === null ||
        !/^image\/(?:avif|webp|png)(?:;|$)/iu.test(contentType)
    ) {
        return (options.unavailable ?? placeholderResponse)();
    }
    return new Response(source.body, {
        status: 200,
        headers: {
            ...PRIVATE_IMAGE_HEADERS,
            'cache-control':
                options.cacheControl ?? PRIVATE_IMAGE_HEADERS['cache-control'],
            'content-type': contentType,
            vary: 'Accept',
        },
    });
};

const authenticate = (context: HonoContext<{ Bindings: Env }>) =>
    Effect.gen(function* () {
        const auth = yield* Auth;
        return yield* auth.service.authenticateSession(
            getCookie(context, auth.config.sessionCookie.name),
        );
    });

// Routes resolve the source URL from an owned feed or entry before calling the
// service, so a cache hit never serves an image the user cannot see. The
// service spends a token only on a cache miss, before it fetches the source.
const fetchAdmission = (session: AuthenticatedSession) =>
    Effect.gen(function* () {
        const limiter = yield* ImageRateLimiter;
        const key = imageRateLimitKey(session.user.id);
        const admit: ImageFetchAdmission = async () =>
            (await limiter.limit({ key })).success;
        return admit;
    });

/** The article's indexed image, or the placeholder when it has none. */
const articleImage = (
    context: HonoContext<{ Bindings: Env }>,
    session: AuthenticatedSession,
    article: { readonly html: string; readonly baseUrl: string | null },
    imageIndex: number,
) =>
    Effect.gen(function* () {
        const proxy = yield* ImageProxy;
        const admitFetch = yield* fetchAdmission(session);
        return yield* Effect.promise(async () => {
            try {
                const sourceUrl = await findArticleImageSource(
                    article.html,
                    article.baseUrl,
                    imageIndex,
                );
                if (sourceUrl === null) return placeholderResponse();
                return transformedResponse(
                    await proxy.transformArticleImage({
                        sourceUrl,
                        accept: context.req.header('Accept') ?? null,
                        admitFetch,
                    }),
                    { cacheControl: ARTICLE_IMAGE_CACHE_CONTROL },
                );
            } catch (error) {
                return error instanceof ImageFetchNotAdmitted
                    ? notAdmittedResponse(error)
                    : placeholderResponse();
            }
        });
    });

const articleIds = (context: HonoContext<{ Bindings: Env }>) => {
    const entryId = parsePositiveId(context.req.param('entryId') ?? '');
    const imageIndex = parsePositiveId(
        context.req.param('imageIndex') ?? '',
        MAX_ARTICLE_IMAGES,
    );
    return entryId === null ||
        imageIndex === null ||
        new URL(context.req.url).search !== ''
        ? null
        : { entryId, imageIndex };
};

export const registerImageRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: ImageRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const services: (env: Env) => Layer.Layer<ImageRouteServices, unknown> =
        dependencies.services ?? imageServices;
    const provideServices = servicesPerEnv(services);
    const run = (
        context: HonoContext<{ Bindings: Env }>,
        program: Effect.Effect<Response, unknown, ImageRouteServices>,
    ) =>
        runRequest(
            context.req.raw,
            program.pipe(provideServices(context.env)),
            errorResponse,
        );

    app.get('/api/images/feeds/:feedId/:preset', (context) => {
        const feedId = parsePositiveId(context.req.param('feedId'));
        const preset = parsePreset(context.req.param('preset'));
        if (
            feedId === null ||
            preset === null ||
            new URL(context.req.url).search !== ''
        ) {
            return notFound();
        }

        return run(
            context,
            Effect.gen(function* () {
                const session = yield* authenticate(context);
                const sources = yield* ImageSources;
                const source = yield* sources.findOwnedFeedSource(
                    session.user.id,
                    feedId,
                );
                if (source === null) return notFound();
                const sourceUrl = source.faviconUrl;
                if (sourceUrl === null) return unavailableFeedImageResponse();

                const proxy = yield* ImageProxy;
                const admitFetch = yield* fetchAdmission(session);
                return yield* Effect.promise(async () => {
                    try {
                        return transformedResponse(
                            await proxy.transformFeedImage({
                                sourceUrl,
                                preset,
                                accept: context.req.header('Accept') ?? null,
                                admitFetch,
                            }),
                            { unavailable: unavailableFeedImageResponse },
                        );
                    } catch (error) {
                        return error instanceof ImageFetchNotAdmitted
                            ? notAdmittedResponse(error)
                            : unavailableFeedImageResponse();
                    }
                });
            }),
        );
    });

    app.get('/api/images/entries/:entryId/full/:imageIndex', (context) => {
        const ids = articleIds(context);
        if (ids === null) return notFound();

        return run(
            context,
            Effect.gen(function* () {
                const fullContent =
                    yield* Effect.serviceOption(ArticleFullContent);
                if (Option.isNone(fullContent)) return notFound();
                const { repository, store } = fullContent.value;

                const session = yield* authenticate(context);
                const owned = yield* repository
                    .findOwnedEntry(session.user.id, ids.entryId)
                    .pipe(
                        Effect.as(true),
                        Effect.catchTag('FullContentNotFound', () =>
                            Effect.succeed(false),
                        ),
                    );
                if (!owned) return notFound();

                // A missing or unreadable record shows the placeholder.
                const record = yield* store
                    .load(ids.entryId)
                    .pipe(Effect.orElseSucceed(() => null));
                if (record === null) return placeholderResponse();
                return yield* articleImage(
                    context,
                    session,
                    { html: record.html, baseUrl: record.sourceUrl },
                    ids.imageIndex,
                );
            }),
        );
    });

    app.get('/api/images/entries/:entryId/:imageIndex', (context) => {
        const ids = articleIds(context);
        if (ids === null) return notFound();

        return run(
            context,
            Effect.gen(function* () {
                const session = yield* authenticate(context);
                const sources = yield* ImageSources;
                const article = yield* sources.findOwnedArticleSource(
                    session.user.id,
                    ids.entryId,
                );
                if (article === null) return notFound();
                return yield* articleImage(
                    context,
                    session,
                    { html: article.contentHtml, baseUrl: article.entryUrl },
                    ids.imageIndex,
                );
            }),
        );
    });

    return app;
};
