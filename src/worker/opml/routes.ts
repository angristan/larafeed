import {
    CreateOpmlImportRequest,
    OpmlImportListResponse,
    OpmlImportResponse,
} from '@shared/http';
import { Effect, Layer } from 'effect';
import type { Hono } from 'hono';

import { NotFound, RateLimited } from '../errors';
import {
    type ApiFailure,
    type Auth,
    apiRoutes,
    requestLayer,
} from '../http/route';
import { OpmlFeatureDisabled, OpmlValidationError } from './errors';
import { OpmlRepository } from './repository';
import { Opml, opmlOptions } from './service';

export interface OpmlRouteDependencies {
    readonly services?: (
        env: Env,
    ) => Layer.Layer<Opml | OpmlRepository | Auth, unknown>;
}

export const opmlServices = (env: Env) =>
    Opml.layer(opmlOptions(env)).pipe(
        Layer.provideMerge(OpmlRepository.layer),
        Layer.provideMerge(requestLayer(env)),
    );

const opmlFailure = (error: unknown): ApiFailure | undefined => {
    if (error instanceof OpmlValidationError) {
        return {
            code: 'validation_error',
            message: 'Invalid request',
            status: 400,
        };
    }
    if (error instanceof RateLimited) {
        return {
            code: 'rate_limited',
            message: 'Too many requests',
            status: 429,
        };
    }
    if (error instanceof OpmlFeatureDisabled) {
        return {
            code: 'service_unavailable',
            message: 'OPML imports are disabled',
            status: 503,
        };
    }
    return undefined;
};

const limit =
    (route: 'create' | 'read' | 'export') =>
    (session: { readonly user: { readonly id: number } }) =>
        Opml.use((opml) => opml.limit(session.user.id, route));

export const registerOpmlRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: OpmlRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? opmlServices,
        // A 2,000,000-character document, escaped in JSON.
        maxBodyBytes: 4_100_000,
        failure: opmlFailure,
    });

    route.post(
        '/api/opml/imports',
        {
            body: CreateOpmlImportRequest,
            response: OpmlImportResponse,
            status: 202,
            // Checked before the body is read, as both are cheaper.
            before: (session) =>
                Opml.use((opml) => opml.requireImportEnabled).pipe(
                    Effect.andThen(limit('create')(session)),
                ),
        },
        ({ session, body }) =>
            Effect.gen(function* () {
                const opml = yield* Opml;
                const created = yield* opml.createImport(
                    session.user.id,
                    body.opml,
                    body.filename,
                );
                if (created.totalItems > 0) {
                    // The cron dispatches whatever this leaves behind.
                    yield* opml
                        .dispatchOutbox(created.totalItems, created.id)
                        .pipe(Effect.catchCause(() => Effect.void));
                }
                return created;
            }),
    );

    route.get(
        '/api/opml/imports',
        { response: OpmlImportListResponse, before: limit('read') },
        ({ session }) =>
            OpmlRepository.use((repository) =>
                repository.listImports(session.user.id),
            ).pipe(Effect.map((imports) => ({ imports }))),
    );

    route.get(
        '/api/opml/imports/:id',
        { ids: ['id'], response: OpmlImportResponse, before: limit('read') },
        ({ session, ids }) =>
            OpmlRepository.use((repository) =>
                repository.getImport(session.user.id, ids.id),
            ).pipe(
                Effect.flatMap((created) =>
                    created === null
                        ? Effect.fail(new NotFound())
                        : Effect.succeed(created),
                ),
            ),
    );

    for (const path of ['/api/opml/export', '/export']) {
        route.getResponse(path, { before: limit('export') }, ({ session }) =>
            Opml.use((opml) => opml.exportOpml(session.user.id)).pipe(
                Effect.map(
                    (document) =>
                        new Response(document, {
                            status: 200,
                            headers: {
                                'cache-control': 'no-store',
                                'content-disposition':
                                    'attachment; filename="feeds.opml"',
                                'content-type':
                                    'application/xml; charset=UTF-8',
                            },
                        }),
                ),
            ),
        );
    }

    return app;
};
