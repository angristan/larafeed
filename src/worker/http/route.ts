import { type ApiErrorCode, ApiErrorResponse } from '@shared/http';
import { type Context, Effect, Exit, Layer, Schema } from 'effect';
import type { Hono, Context as HonoContext } from 'hono';
import { getCookie } from 'hono/cookie';

import { Auth, type AuthenticatedSession } from '../auth/service';
import { Database } from '../db/database';
import { errorTag, ValidationError } from '../errors';
import { recoverHttpCause } from './failures';
import { isRequestBodyTooLarge, readBoundedJsonBody } from './request-body';

export { Auth };

/** The services every API request gets: D1 through Drizzle, and auth. */
export const requestLayer = (env: Env) =>
    Auth.layer(env).pipe(Layer.provideMerge(Database.layer(env.DB)));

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
    const servicesOf = (env: Env) =>
        Effect.suspend(() => {
            const key = env ?? noEnv;
            let services = built.get(key);
            if (services === undefined) {
                // The scope closes as soon as the layer is built, so these
                // layers must not hold scoped (Layer.scoped) resources.
                services = Effect.runPromiseExit(
                    Effect.scoped(Layer.build(layer(env))),
                );
                built.set(key, services);
            }
            const pending = services;
            return Effect.promise(() => pending).pipe(
                Effect.flatMap((exit) => {
                    // Build again on the next request instead of caching a
                    // failure, unless a newer build already replaced it.
                    if (Exit.isFailure(exit) && built.get(key) === pending) {
                        built.delete(key);
                    }
                    return exit;
                }),
            );
        });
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

export const failure = (
    code: ApiErrorCode,
    message: string,
    status: number,
): ApiFailure => ({ code, message, status });

/** The JSON error for the shared, auth, and request-body errors. */
export const apiFailure = (error: unknown): ApiFailure => {
    if (isRequestBodyTooLarge(error)) {
        return failure('payload_too_large', 'Request body is too large', 413);
    }
    switch (errorTag(error)) {
        case 'ValidationError':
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

/**
 * The body of a route that takes no input: exactly `{}`. Schema.Struct({})
 * would also accept arrays, objects with keys, and primitives.
 */
export const EmptyJsonObject = Schema.Record(Schema.String, Schema.Never);

/**
 * Reads and decodes a JSON body. A body that does not match `schema` fails
 * with `invalid(body)`, a ValidationError by default.
 */
export const decodeJsonBody = <S extends Schema.ConstraintDecoder<unknown>>(
    request: Request,
    schema: S,
    maxBytes: number,
    invalid: (body: unknown) => unknown = () => new ValidationError(),
) =>
    readBoundedJsonBody(request, maxBytes).pipe(
        Effect.mapError((error) =>
            isRequestBodyTooLarge(error) ? error : new ValidationError(),
        ),
        Effect.flatMap((body) =>
            Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(
                body,
            ).pipe(Effect.mapError(() => invalid(body))),
        ),
    );

/** Adds `extra`, such as Set-Cookie, to the JSON headers. */
const withHeaders = (extra: Headers | undefined): HeadersInit => {
    if (extra === undefined) return JSON_HEADERS;
    const headers = new Headers(JSON_HEADERS);
    for (const [name, value] of extra) headers.append(name, value);
    return headers;
};

/** Checks `value` against `schema` and encodes it as a JSON response. */
export const jsonResponse = (
    schema: Schema.ConstraintCodec<unknown>,
    value: unknown,
    status = 200,
    headers?: Headers,
) =>
    Schema.decodeUnknownEffect(schema)(value).pipe(
        Effect.flatMap(Schema.encodeUnknownEffect(schema)),
        Effect.map(
            (body) =>
                new Response(JSON.stringify(body), {
                    status,
                    headers: withHeaders(headers),
                }),
        ),
    );

/** A 204 response, with `headers` such as Set-Cookie. */
const noContentResponse = (headers?: Headers) => {
    const response = new Response(null, {
        status: 204,
        headers: { 'cache-control': 'no-store' },
    });
    // Set-Cookie headers getSetCookie() reads must be appended one by one.
    for (const [name, value] of headers ?? []) {
        response.headers.append(name, value);
    }
    return response;
};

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
    /** The value of the request cookie `name`. */
    readonly cookie: (name: string) => string | undefined;
    /** Headers to add to the response, such as Set-Cookie. */
    readonly responseHeaders: Headers;
}

interface RequestSpec<
    Id extends string,
    Body extends Schema.ConstraintDecoder<unknown>,
    R,
> {
    readonly ids?: readonly Id[];
    readonly body?: Body;
    /** Maps a body that does not match `body` to an error. */
    readonly invalidBody?: (body: unknown) => unknown;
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
    /** Without a response schema, the route answers 204 No Content. */
    readonly response?: Response;
    /** The status of a JSON response: 200 by default. */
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
        respond: (
            value: A,
            headers: Headers | undefined,
        ) => Effect.Effect<Response, unknown>,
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
                              spec.invalidBody,
                          );
                // Created on first use: most routes add no headers.
                let responseHeaders: Headers | undefined;
                const value = yield* handler({
                    request,
                    env: context.env,
                    params: context.req.param(),
                    session,
                    ids,
                    body,
                    param: (name) => context.req.param(name),
                    cookie: (name) => getCookie(context, name),
                    get responseHeaders() {
                        responseHeaders ??= new Headers();
                        return responseHeaders;
                    },
                });
                return yield* respond(value, responseHeaders);
            }).pipe(provideServices(context.env));
            return runRequest(request, program, errorResponse);
        });
    };

    const route =
        (method: HttpMethod) =>
        <
            Id extends string,
            Response extends Schema.ConstraintCodec<unknown> = Schema.Void,
            Body extends Schema.ConstraintDecoder<unknown> = never,
        >(
            path: string,
            spec: RouteSpec<Id, Body, Response, R>,
            handler: (
                input: RouteInput<Id, Body['Type']>,
            ) => Effect.Effect<Response['Encoded'], unknown, R | Auth>,
        ) =>
            register(method, path, spec, handler, (value, headers) =>
                spec.response === undefined
                    ? Effect.succeed(noContentResponse(headers))
                    : jsonResponse(spec.response, value, spec.status, headers),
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
