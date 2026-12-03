import { FaviconRefreshResponse } from '@shared/http';
import { Context, Effect, Layer, Schema } from 'effect';
import type { Hono } from 'hono';

import { Database } from '../db/database';
import { RateLimited, StorageError } from '../errors';
import { reportUnexpectedHttpError } from '../http/failures';
import {
    type Auth,
    apiErrorResponse,
    apiRoutes,
    requestLayer,
    servicesPerEnv,
} from '../http/route';
import {
    FAVICON_ASSET_CACHE_CONTROL,
    FaviconAssets,
    feedFaviconUrl,
} from './assets';
import { faviconRefreshEnabled } from './cron';
import { faviconDarknessEnabled } from './darkness';
import { FaviconOrchestrator } from './orchestration';
import { faviconLayer } from './runtime';
import { Favicons } from './service';

const REFRESH_PATH = '/api/feeds/:feedId/favicon/refresh';

/** Limits manual refreshes per user and feed. */
export class FaviconRefreshLimiter extends Context.Service<
    FaviconRefreshLimiter,
    Pick<RateLimit, 'limit'>
>()('larafeed/FaviconRefreshLimiter') {}

class FaviconSchedulingError extends Schema.TaggedError<FaviconSchedulingError>()(
    'FaviconSchedulingError',
    {},
) {}

export const faviconServices = (env: Env) =>
    faviconLayer(env).pipe(
        Layer.merge(
            Layer.succeed(FaviconRefreshLimiter, env.AUTH_RATE_LIMITER),
        ),
        Layer.provideMerge(requestLayer(env)),
    );

/**
 * A D1 client whose every statement starts an unconstrained session, so it
 * may read from a replica. An asset never changes once stored.
 */
const replicaReads = (d1: D1Database) =>
    ({
        prepare: (query: string) =>
            d1.withSession('first-unconstrained').prepare(query),
    }) as D1Database;

const assetServices = (env: Env) =>
    FaviconAssets.layer.pipe(
        Layer.provide(Database.layer(replicaReads(env.DB))),
    );

export interface FaviconRouteDependencies {
    readonly services?: (
        env: Env,
    ) => Layer.Layer<
        Favicons | FaviconOrchestrator | FaviconRefreshLimiter | Auth,
        unknown
    >;
    readonly assets?: (env: Env) => Layer.Layer<FaviconAssets, unknown>;
    readonly enabled?: (env: Env) => boolean;
    readonly cache?: Pick<Cache, 'match' | 'put'>;
}

const assetHeaders = (
    hash: string,
    contentType: string,
): Record<string, string> => ({
    'cache-control': FAVICON_ASSET_CACHE_CONTROL,
    'content-type': contentType,
    etag: `"${hash}"`,
    'referrer-policy': 'no-referrer',
    'x-content-type-options': 'nosniff',
    ...(contentType === 'image/svg+xml'
        ? {
              'content-security-policy':
                  "default-src 'none'; style-src 'unsafe-inline'; sandbox",
              // MCP App views run in the MCP host's iframe on another origin
              // and load these public, content-addressed URLs in <img>.
              'cross-origin-resource-policy': 'cross-origin',
          }
        : {}),
});

const noStore = (status: number) =>
    new Response(null, { status, headers: { 'cache-control': 'no-store' } });

const isId = (value: string) =>
    /^[1-9]\d*$/u.test(value) && Number.isSafeInteger(Number(value));

export const registerFaviconRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: FaviconRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const enabled =
        dependencies.enabled ??
        ((env: Env) =>
            faviconRefreshEnabled(env) && faviconDarknessEnabled(env));
    const provideAssets = servicesPerEnv(dependencies.assets ?? assetServices);

    app.get('/api/public/favicons/v1/:filename', async (context) => {
        const filename = context.req.param('filename') ?? '';
        const hash = /^([a-f0-9]{64})\.png$/u.exec(filename)?.[1];
        if (hash === undefined || new URL(context.req.url).search)
            return noStore(404);

        const cache =
            dependencies.cache ??
            (caches as CacheStorage & { readonly default: Cache }).default;
        const cacheKey = new Request(context.req.url, { method: 'GET' });
        try {
            const cached = await cache.match(cacheKey);
            if (cached !== undefined) {
                // Cached entries live for up to a year, so apply the current
                // headers instead of the ones stored with the entry.
                const contentType = cached.headers.get('content-type');
                return contentType === null
                    ? cached
                    : new Response(cached.body, {
                          status: cached.status,
                          headers: assetHeaders(hash, contentType),
                      });
            }
        } catch {
            // A cache outage must not hide a durable D1 asset.
        }

        try {
            const asset = await Effect.runPromise(
                FaviconAssets.use((assets) => assets.find(hash)).pipe(
                    provideAssets(context.env),
                ),
            );
            if (asset === null) return noStore(404);
            const response = new Response(new Uint8Array(asset.bytes), {
                status: 200,
                headers: assetHeaders(hash, asset.contentType),
            });
            try {
                await cache.put(cacheKey, response.clone());
            } catch {
                // The browser can still cache this durable response.
            }
            return response;
        } catch (error) {
            reportUnexpectedHttpError(error);
            return noStore(503);
        }
    });

    // Checked before authentication, as the refresh route always did.
    app.post(REFRESH_PATH, (context, next) => {
        if (!enabled(context.env))
            return apiErrorResponse({
                code: 'service_unavailable',
                message: 'Favicon refresh is disabled',
                status: 503,
            });
        if (
            !isId(context.req.param('feedId')) ||
            new URL(context.req.url).search !== ''
        )
            return apiErrorResponse({
                code: 'not_found',
                message: 'Not found',
                status: 404,
            });
        return next();
    });

    const route = apiRoutes({
        app,
        services: dependencies.services ?? faviconServices,
        maxBodyBytes: 0,
        failure: (error) => {
            if (error instanceof RateLimited)
                return {
                    code: 'rate_limited',
                    message: 'Too many requests',
                    status: 429,
                };
            if (error instanceof FaviconSchedulingError)
                return {
                    code: 'service_unavailable',
                    message: 'Service unavailable',
                    status: 503,
                };
            return undefined;
        },
    });

    route.post(
        REFRESH_PATH,
        { ids: ['feedId'], response: FaviconRefreshResponse, status: 202 },
        ({ session, ids }) =>
            Effect.gen(function* () {
                const userId = session.user.id;
                const limiter = yield* FaviconRefreshLimiter;
                const rate = yield* Effect.tryPromise({
                    try: () =>
                        limiter.limit({
                            key: `favicon-refresh:${userId}:${ids.feedId}`,
                        }),
                    catch: (cause) => new StorageError({ cause }),
                });
                if (!rate.success) return yield* new RateLimited();

                const favicons = yield* Favicons;
                const orchestrator = yield* FaviconOrchestrator;
                const target = yield* favicons.findOwned(userId, ids.feedId);
                yield* orchestrator
                    .scheduleFeed(target.feedId, true)
                    .pipe(Effect.mapError(() => new FaviconSchedulingError()));
                return {
                    feedId: target.feedId,
                    faviconUrl: feedFaviconUrl({
                        feedId: target.feedId,
                        upstreamUrl: target.faviconUrl,
                        assetHash: target.faviconAssetHash,
                    }),
                };
            }),
    );
    return app;
};
