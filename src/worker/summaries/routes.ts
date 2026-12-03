import { EntrySummaryResponse } from '@shared/http';
import { Effect, Layer } from 'effect';
import type { Hono } from 'hono';

import { errorTag } from '../errors';
import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    EmptyJsonObject,
    failure,
    requestLayer,
} from '../http/route';
import { Summaries, summaryOptions } from './service';

export interface SummaryRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Summaries | Auth, unknown>;
}

export const summaryServices = (env: Env) =>
    Layer.unwrap(summaryOptions(env).pipe(Effect.map(Summaries.layer))).pipe(
        Layer.provideMerge(requestLayer(env)),
    );

const summaryFailure = (error: unknown): ApiFailure | undefined => {
    switch (errorTag(error)) {
        case 'SummaryContentUnavailable':
            return failure('conflict', 'Article content is unavailable', 409);
        case 'SummaryGenerationInProgress':
            return failure(
                'conflict',
                'Summary generation is already in progress',
                409,
            );
        case 'SummaryContentChanged':
            return failure(
                'conflict',
                'Article content changed; retry summary generation',
                409,
            );
        case 'RateLimited':
            return failure('rate_limited', 'Too many summary requests', 429);
        case 'SummaryFeatureDisabled':
            return failure(
                'service_unavailable',
                'AI summaries are disabled',
                503,
            );
        case 'SummaryConfigError':
        case 'SummaryProviderError':
        case 'StorageError':
            return failure(
                'service_unavailable',
                'Summary service unavailable',
                503,
            );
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
