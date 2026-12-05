import { Clock, Effect, Layer } from 'effect';
import type { Hono } from 'hono';

import { RateLimited, StorageError } from '../errors';
import { requestLayer, servicesPerEnv } from '../http/route';
import { Reader } from '../reader/service';
import { subscriptionOptions } from '../subscriptions/routes';
import { Subscriptions } from '../subscriptions/service';
import { registerFeverRoutes } from './fever';
import { registerGoogleReaderRoutes } from './google-reader';
import type { CompatibilityRateLimit, CompatibilityServices } from './http';
import { Compat } from './repository';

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

export const registerCompatibilityRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: CompatibilityRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const options = {
        provideServices: servicesPerEnv(
            dependencies.services ?? compatibilityServices,
        ),
        loginRateLimit: dependencies.loginRateLimit ?? defaultLoginRateLimit,
        syncRateLimit: dependencies.syncRateLimit ?? defaultSyncRateLimit,
        nowSeconds: Clock.currentTimeMillis.pipe(
            Effect.map((now) => Math.floor(now / 1_000)),
        ),
    };
    registerGoogleReaderRoutes(app, options);
    registerFeverRoutes(app, options);
    return app;
};
