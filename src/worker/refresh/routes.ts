import { RefreshCommandResponse } from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import type { Hono } from 'hono';

import { RateLimited } from '../errors';
import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    parseId,
    requestLayer,
} from '../http/route';
import { ManualRefreshCooldownError, RefreshAlreadyActiveError } from '../jobs';
import { ManualRefresh } from './manual';
import { RefreshUnavailable, refreshLayer } from './runtime';

/** `{}` and nothing else: no keys, no array. */
const EmptyJsonObject = Schema.Record(Schema.String, Schema.Never);

export interface RefreshRouteDependencies {
    readonly services?: (
        env: Env,
    ) => Layer.Layer<ManualRefresh | Auth, unknown>;
}

export const refreshRouteServices = (env: Env) =>
    ManualRefresh.layer(env.AUTH_RATE_LIMITER).pipe(
        Layer.provideMerge(refreshLayer(env)),
        Layer.provideMerge(requestLayer(env)),
    );

const refreshFailure = (error: unknown): ApiFailure | undefined => {
    if (error instanceof ManualRefreshCooldownError) {
        const seconds = Math.ceil((error.retryAt - Date.now()) / 1_000);
        return {
            code: 'rate_limited',
            message: 'This feed was refreshed less than five minutes ago',
            status: 429,
            headers: { 'retry-after': String(Math.max(1, seconds)) },
        };
    }
    if (error instanceof RefreshAlreadyActiveError) {
        return {
            code: 'conflict',
            message: 'A refresh is already active for this feed',
            status: 409,
        };
    }
    if (error instanceof RateLimited) {
        return {
            code: 'rate_limited',
            message: 'Too many requests',
            status: 429,
        };
    }
    if (error instanceof RefreshUnavailable) {
        return {
            code: 'service_unavailable',
            message: 'Service unavailable',
            status: 503,
        };
    }
    return undefined;
};

export const registerRefreshRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: RefreshRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? refreshRouteServices,
        maxBodyBytes: 1_024,
        failure: refreshFailure,
    });

    route.post(
        '/api/feeds/:id/refresh',
        {
            body: EmptyJsonObject,
            response: RefreshCommandResponse,
            status: 202,
        },
        ({ request, session, param }) =>
            Effect.gen(function* () {
                // After the body: an oversized body is a 413 even with a bad ID.
                const feedId = yield* parseId(param('id'));
                const manual = yield* ManualRefresh;
                const { job, operationId } = yield* manual.request(
                    session.user.id,
                    feedId,
                    request.headers.get('Idempotency-Key'),
                );
                return { jobId: job.id, operationId, state: job.state };
            }),
    );

    return app;
};
