import { type ApiErrorCode, ApiErrorResponse } from '@shared/http';
import { Context, Effect, Exit, Layer, Schema } from 'effect';
import type { Hono, Context as HonoContext } from 'hono';
import { getCookie } from 'hono/cookie';

import { type AuthRuntime, makeDefaultAuthRuntime } from '../auth/routes';
import type { AuthenticatedSession } from '../auth/service';
import { Database } from '../db/database';
import { ValidationError } from '../errors';
import { makeD1 } from '../infrastructure/d1';
import { recoverHttpCause } from './failures';
import { isRequestBodyTooLarge, readBoundedJsonBody } from './request-body';

export class Auth extends Context.Service<Auth, AuthRuntime>()(
    'larafeed/Auth',
) {
    static readonly layer = (env: Env) =>
        Layer.effect(
            Auth,
            Effect.suspend(() => makeDefaultAuthRuntime(env, makeD1(env.DB))),
        );
}

/** The services every API request gets: D1 through Drizzle, and auth. */
export const requestLayer = (env: Env) =>
    Layer.merge(Database.layer(env.DB), Auth.layer(env));

/**
 * Builds `layer(env)` once per `env` object and reuses the services for
 * every request of the isolate. Building them per request cost more CPU
 * than the queries of a light endpoint: each service defines its
 * `Effect.fn` operations, and a new Drizzle instance derives its column
 * names again. The services hold only `env` bindings and configuration,
 * and a new `env` object gets new services.
 */
export const servicesPerEnv = <R, E>(
    layer: (env: Env) => Layer.Layer<R, E>,
) => {
    const built = new WeakMap<
        object,
        Promise<Exit.Exit<Context.Context<R>, E>>
    >();
    // Hono passes no env to `app.request` without one, as in route tests.
    const noEnv = {};
    const servicesOf = (env: Env) => {
        const key = env ?? noEnv;
        return Effect.promise(() => {
            let services = built.get(key);
            if (services === undefined) {
                services = Effect.runPromiseExit(
                    Effect.scoped(Layer.build(layer(env))),
                );
                built.set(key, services);
            }
            return services;
        }).pipe(
            Effect.flatMap((exit) => {
                // Build again on the next request instead of caching a failure.
                if (Exit.isFailure(exit)) built.delete(key);
                return exit;
            }),
        );
    };
    /** Provides the services of `env` to `effect`. */
    return (env: Env) =>
        <A, E2, R2>(
            effect: Effect.Effect<A, E2, R2>,
        ): Effect.Effect<A, E | E2, Exclude<R2, R>> =>
            Effect.flatMap(servicesOf(env), (services) =>
                Effect.provideContext(effect, services),
            );
};

export interface ApiFailure {
    readonly code: ApiErrorCode;
    readonly message: string;
    readonly status: number;
    readonly headers?: Readonly<Record<string, string>>;
}

const tagOf = (error: unknown): string | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    const tag = Reflect.get(error, '_tag');
    return typeof tag === 'string' ? tag : undefined;
};

const failure = (
    code: ApiErrorCode,
    message: string,
    status: number,
): ApiFailure => ({ code, message, status });

/** The JSON error for the shared, auth, and request-body errors. */
export const apiFailure = (error: unknown): ApiFailure => {
    if (isRequestBodyTooLarge(error)) {
        return failure('payload_too_large', 'Request body is too large', 413);
    }
    switch (tagOf(error)) {
        case 'ValidationError':
        case 'AuthValidationError':
            return failure('validation_error', 'Invalid request', 400);
        case 'Unauthenticated':
            return failure('unauthenticated', 'Authentication required', 401);
        case 'Forbidden':
            return failure('forbidden', 'Forbidden', 403);
        case 'CsrfInvalid':
            return failure('csrf_invalid', 'Request verification failed', 403);
        case 'NotFound':
            return failure('not_found', 'Not found', 404);
        case 'StorageError':
        case 'AuthStorageError':
            return failure('service_unavailable', 'Service unavailable', 503);
        default:
            return failure(
                'internal_server_error',
                'Internal server error',
                500,
            );
    }
};

const JSON_HEADERS = {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=UTF-8',
} as const;

/** The JSON error response for `safe`. */
export const apiErrorResponse = (safe: ApiFailure): Response => {
    try {
        const body = Schema.encodeUnknownSync(ApiErrorResponse)(
            ApiErrorResponse.make({
                error: { code: safe.code, message: safe.message },
            }),
        );
        return new Response(JSON.stringify(body), {
            status: safe.status,
            headers:
                safe.headers === undefined
                    ? JSON_HEADERS
                    : { ...JSON_HEADERS, ...safe.headers },
        });
    } catch {
        return new Response(
            '{"error":{"code":"internal_server_error","message":"Internal server error"}}',
            { status: 500, headers: JSON_HEADERS },
        );
    }
};

/**
 * Runs a request's program, turning failures into responses. Interruption
 * (the client went away) propagates; server errors are recorded.
 */
export const runRequest = (
    request: Request,
    program: Effect.Effect<Response, unknown>,
    errorResponse: (error: unknown) => Response,
): Promise<Response> =>
    Effect.runPromise(
        program.pipe(
            Effect.catchCause((cause) =>
                recoverHttpCause(cause, errorResponse),
            ),
        ),
        { signal: request.signal },
    );

/** A path ID: a positive safe integer. */
export const parseId = (value: string | undefined) => {
    if (value === undefined || !/^[1-9]\d*$/u.test(value)) {
        return Effect.fail(new ValidationError());
    }
    const id = Number(value);
    return Number.isSafeInteger(id)
        ? Effect.succeed(id)
        : Effect.fail(new ValidationError());
};

const decodeJsonBody = <S extends Schema.ConstraintDecoder<unknown>>(
    request: Request,
    schema: S,
    maxBytes: number,
) =>
    readBoundedJsonBody(request, maxBytes).pipe(
        Effect.mapError((error) =>
            isRequestBodyTooLarge(error) ? error : new ValidationError(),
        ),
        Effect.flatMap((body) =>
            Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(
                body,
            ).pipe(Effect.mapError(() => new ValidationError())),
        ),
    );

const jsonResponse = (
    schema: Schema.ConstraintCodec<unknown>,
    value: unknown,
    status = 200,
) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.flatMap(Schema.encodeUnknownEffect(schema)),
        Effect.map(
            (body) =>
                new Response(JSON.stringify(body), {
                    status,
                    headers: JSON_HEADERS,
                }),
        ),
    );

export interface RouteInput<Id extends string, Body> {
    readonly request: Request;
    readonly env: Env;
    /** Every path parameter, as Hono decodes it. */
    readonly params: Readonly<Record<string, string>>;
    readonly session: AuthenticatedSession;
    /** Path parameters, each a positive safe integer. */
    readonly ids: Readonly<Record<Id, number>>;
    readonly body: Body;
    /** A raw path parameter, for a route that must check it after the body. */
    readonly param: (name: string) => string | undefined;
}

interface RequestSpec<
    Id extends string,
    Body extends Schema.ConstraintDecoder<unknown>,
    R,
> {
    readonly ids?: readonly Id[];
    readonly body?: Body;
    /**
     * Runs after authentication, before the path IDs and the body are
     * decoded: a rate limit or a feature switch that must answer first.
     */
    readonly before?: (
        session: AuthenticatedSession,
    ) => Effect.Effect<void, unknown, R | Auth>;
}

interface RouteSpec<
    Id extends string,
    Body extends Schema.ConstraintDecoder<unknown>,
    Response extends Schema.ConstraintCodec<unknown>,
    R,
> extends RequestSpec<Id, Body, R> {
    readonly response: Response;
    /** The success status; 200 by default. */
    readonly status?: number;
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Registers session-authenticated JSON routes. Each request authenticates
 * the session, checks CSRF for anything but GET, decodes the path IDs and
 * the JSON body, runs the handler with the request's services, and encodes
 * the response. Failures become `ApiErrorResponse` bodies: `failure` maps
 * module-specific errors first, then `apiFailure` maps the shared ones.
 */
export const apiRoutes = <R>(options: {
    readonly app: Hono<{ Bindings: Env }>;
    readonly services: (env: Env) => Layer.Layer<R | Auth, unknown>;
    readonly maxBodyBytes: number;
    readonly failure?: (error: unknown) => ApiFailure | undefined;
}) => {
    const errorResponse = (error: unknown) =>
        apiErrorResponse(options.failure?.(error) ?? apiFailure(error));
    const provideServices = servicesPerEnv(options.services);

    const authenticate = (context: HonoContext<{ Bindings: Env }>) =>
        Effect.gen(function* () {
            const auth = yield* Auth;
            const session = yield* auth.service.authenticateSession(
                getCookie(context, auth.config.sessionCookie.name),
            );
            const request = context.req.raw;
            if (request.method !== 'GET') {
                yield* auth.service.authorizeMutation(session, {
                    method: request.method,
                    origin: request.headers.get('Origin') ?? undefined,
                    contentType:
                        request.headers.get('Content-Type') ?? undefined,
                    csrfCookieToken: getCookie(
                        context,
                        auth.config.csrfCookie.name,
                    ),
                    csrfHeaderToken:
                        request.headers.get('X-CSRF-Token') ?? undefined,
                });
            }
            return session;
        });

    const register = <
        Id extends string,
        Body extends Schema.ConstraintDecoder<unknown>,
        A,
    >(
        method: HttpMethod,
        path: string,
        spec: RequestSpec<Id, Body, R>,
        handler: (
            input: RouteInput<Id, Body['Type']>,
        ) => Effect.Effect<A, unknown, R | Auth>,
        respond: (value: A) => Effect.Effect<Response, unknown>,
    ) => {
        options.app.on(method, path, (context) => {
            const request = context.req.raw;
            const program = Effect.gen(function* () {
                const session = yield* authenticate(context);
                if (spec.before !== undefined) yield* spec.before(session);
                const ids = {} as Record<Id, number>;
                for (const name of spec.ids ?? []) {
                    ids[name] = yield* parseId(context.req.param(name));
                }
                const body =
                    spec.body === undefined
                        ? undefined
                        : yield* decodeJsonBody(
                              request,
                              spec.body,
                              options.maxBodyBytes,
                          );
                const value = yield* handler({
                    request,
                    env: context.env,
                    params: context.req.param(),
                    session,
                    ids,
                    body,
                    param: (name) => context.req.param(name),
                });
                return yield* respond(value);
            }).pipe(provideServices(context.env));
            return runRequest(request, program, errorResponse);
        });
    };

    const route =
        (method: HttpMethod) =>
        <
            Id extends string,
            Response extends Schema.ConstraintCodec<unknown>,
            Body extends Schema.ConstraintDecoder<unknown> = never,
        >(
            path: string,
            spec: RouteSpec<Id, Body, Response, R>,
            handler: (
                input: RouteInput<Id, Body['Type']>,
            ) => Effect.Effect<Response['Encoded'], unknown, R | Auth>,
        ) =>
            register(method, path, spec, handler, (value) =>
                jsonResponse(spec.response, value, spec.status),
            );

    return {
        get: route('GET'),
        post: route('POST'),
        put: route('PUT'),
        patch: route('PATCH'),
        delete: route('DELETE'),
        /** A GET route whose handler builds the Response, for a non-JSON body. */
        getResponse: <Id extends string = never>(
            path: string,
            spec: RequestSpec<Id, never, R>,
            handler: (
                input: RouteInput<Id, undefined>,
            ) => Effect.Effect<Response, unknown, R | Auth>,
        ) => register('GET', path, spec, handler, Effect.succeed),
    };
};
