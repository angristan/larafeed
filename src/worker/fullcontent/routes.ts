import { EntryFullContentResponse } from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import type { Hono } from 'hono';

import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    type RouteInput,
    requestLayer,
} from '../http/route';
import type { FullContentFetchError } from './errors';
import {
    FullContent,
    type FullContentService,
    fullContentOptions,
} from './service';

const EmptyJsonObject = Schema.Struct({});

export interface FullContentRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<FullContent | Auth, unknown>;
}

export const fullContentServices = (env: Env) =>
    Layer.unwrap(
        fullContentOptions(env, {
            proxyImages: env.IMAGES_ENABLED === 'true',
        }).pipe(Effect.map(FullContent.layer)),
    ).pipe(Layer.provideMerge(requestLayer(env)));

const fetchErrorMessage = (error: FullContentFetchError): string => {
    switch (error.kind) {
        case 'timeout':
            return 'The publisher’s site timed out';
        case 'http':
            return error.status === undefined
                ? 'The publisher’s site returned an error'
                : `The publisher’s site returned HTTP ${error.status}`;
        case 'policy':
            return 'The article link cannot be fetched';
        case 'unsupported_content':
            return 'The article link is not an HTML page';
        case 'too_large':
            return 'The article page is too large to fetch';
        default:
            return 'Could not reach the publisher’s site';
    }
};

const failure = (
    code: ApiFailure['code'],
    message: string,
    status: number,
): ApiFailure => ({ code, message, status });

const fullContentFailure = (error: unknown): ApiFailure | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    switch (Reflect.get(error, '_tag')) {
        case 'FullContentSourceMissing':
            return failure(
                'conflict',
                'This entry has no article link to fetch',
                409,
            );
        case 'FullContentUnavailable':
            return failure(
                'conflict',
                'Fetch the full article before summarizing it',
                409,
            );
        case 'FullContentTooLarge':
            return failure(
                'conflict',
                'The full article is too large to store',
                409,
            );
        case 'FullContentFetchError':
            return failure(
                'bad_gateway',
                fetchErrorMessage(error as FullContentFetchError),
                502,
            );
        case 'FullContentExtractError':
            return failure(
                'bad_gateway',
                'Could not extract the article from the page',
                502,
            );
        case 'RateLimited':
            return failure(
                'rate_limited',
                'Too many full article requests',
                429,
            );
        case 'FullContentDisabled':
            return failure(
                'service_unavailable',
                'Full article fetching is disabled',
                503,
            );
        case 'FullContentSummaryDisabled':
            return failure(
                'service_unavailable',
                'AI summaries are disabled',
                503,
            );
        case 'FullContentConfigError':
        case 'InvariantError':
        case 'StorageError':
        case 'SummaryProviderError':
        case 'AuthStorageError':
            return failure(
                'service_unavailable',
                'Full article service unavailable',
                503,
            );
        default:
            return undefined;
    }
};

export const registerFullContentRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: FullContentRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? fullContentServices,
        maxBodyBytes: 1_024,
        failure: fullContentFailure,
    });

    route.get(
        '/api/entries/:id/full-content',
        { ids: ['id'], response: EntryFullContentResponse },
        ({ session, ids }) =>
            FullContent.use((service) => service.get(session.user.id, ids.id)),
    );

    // Fetching and summarizing call other services, so both count against
    // the user's limit.
    const limited =
        (
            run: (
                service: FullContentService,
                userId: number,
                entryId: number,
            ) => Effect.Effect<typeof EntryFullContentResponse.Type, unknown>,
        ) =>
        ({ session, ids }: RouteInput<'id', unknown>) =>
            Effect.gen(function* () {
                const service = yield* FullContent;
                yield* service.limit(session.user.id);
                return yield* run(service, session.user.id, ids.id);
            });
    const spec = {
        ids: ['id'],
        body: EmptyJsonObject,
        response: EntryFullContentResponse,
    } as const;

    route.post(
        '/api/entries/:id/full-content',
        spec,
        limited((service, userId, entryId) =>
            service.fetchContent(userId, entryId),
        ),
    );
    route.post(
        '/api/entries/:id/full-content/summary',
        spec,
        limited((service, userId, entryId) =>
            service.summarize(userId, entryId),
        ),
    );

    return app;
};
