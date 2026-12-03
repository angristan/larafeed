import { EntrySummaryResponse } from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import type { Hono } from 'hono';

import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    requestLayer,
} from '../http/route';
import { Summaries, summaryOptions } from './service';

const EmptyJsonObject = Schema.Struct({});

export interface SummaryRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Summaries | Auth, unknown>;
}

export const summaryServices = (env: Env) =>
    Layer.unwrap(summaryOptions(env).pipe(Effect.map(Summaries.layer))).pipe(
        Layer.provideMerge(requestLayer(env)),
    );

const conflict = (message: string): ApiFailure => ({
    code: 'conflict',
    message,
    status: 409,
});

const summaryFailure = (error: unknown): ApiFailure | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    switch (Reflect.get(error, '_tag')) {
        case 'SummaryContentUnavailable':
            return conflict('Article content is unavailable');
        case 'SummaryGenerationInProgress':
            return conflict('Summary generation is already in progress');
        case 'SummaryContentChanged':
            return conflict(
                'Article content changed; retry summary generation',
            );
        case 'RateLimited':
            return {
                code: 'rate_limited',
                message: 'Too many summary requests',
                status: 429,
            };
        case 'SummaryFeatureDisabled':
            return {
                code: 'service_unavailable',
                message: 'AI summaries are disabled',
                status: 503,
            };
        case 'SummaryConfigError':
        case 'SummaryProviderError':
        case 'StorageError':
        case 'AuthStorageError':
            return {
                code: 'service_unavailable',
                message: 'Summary service unavailable',
                status: 503,
            };
        default:
            return undefined;
    }
};

export const registerSummaryRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: SummaryRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? summaryServices,
        maxBodyBytes: 1_024,
        failure: summaryFailure,
    });

    route.get(
        '/api/entries/:id/summary',
        { ids: ['id'], response: EntrySummaryResponse },
        ({ session, ids }) =>
            Summaries.use((summaries) =>
                summaries.get(session.user.id, ids.id),
            ),
    );

    route.post(
        '/api/entries/:id/summary',
        { ids: ['id'], body: EmptyJsonObject, response: EntrySummaryResponse },
        ({ session, ids }) =>
            Effect.gen(function* () {
                const summaries = yield* Summaries;
                yield* summaries.limit(session.user.id);
                return yield* summaries.generate(session.user.id, ids.id);
            }),
    );

    return app;
};
