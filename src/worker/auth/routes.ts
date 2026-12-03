import {
    AccessLinkResponse,
    AccessRegistrationOptionsRequest,
    AccessRegistrationVerifyRequest,
    AppTokenListResponse,
    AuthConfigResponse,
    AuthenticatedSessionResponse,
    AuthenticationOptionsRequest,
    AuthenticationOptionsResponse,
    AuthenticationVerifyRequest,
    CreateAppTokenRequest,
    CreatedAppTokenResponse,
    CreateEnrollmentLinkRequest,
    CreateRecoveryLinkRequest,
    DevLoginRequest,
    PasskeyListResponse,
    PasskeyRegistrationOptionsRequest,
    PasskeyRegistrationVerifyRequest,
    PasskeyResponse,
    RegistrationOptionsResponse,
    UnauthenticatedSessionResponse,
} from '@shared/http';
import type { AuthUser } from '@shared/schemas/auth';
import { Effect, type Layer, Schema } from 'effect';
import type { Hono, Context as HonoContext } from 'hono';
import { generateCookie, getCookie } from 'hono/cookie';

import { type RateLimited, ValidationError } from '../errors';
import {
    type ApiFailure,
    apiErrorResponse,
    apiFailure,
    apiRoutes,
    decodeJsonBody,
    jsonResponse,
    requestLayer,
    runRequest,
    servicesPerEnv,
} from '../http/route';
import type { D1 } from '../infrastructure/d1';
import { CsrfInvalid } from './errors';
import {
    Auth,
    type AuthRuntime,
    type CookieValue,
    type SessionCookieMaterial,
} from './service';

export type { AuthRuntime } from './service';

const MAX_JSON_BODY_BYTES = 64 * 1_024;

const EmptyJsonObject = Schema.Struct({});
const OperatorAccessRequest = Schema.Union([
    Schema.Struct({
        mode: Schema.Literal('initial-admin'),
        username: Schema.String.check(
            Schema.isTrimmed(),
            Schema.isLengthBetween(1, 100),
        ),
        email: Schema.String.check(
            Schema.isTrimmed(),
            Schema.isLengthBetween(1, 320),
        ),
        displayName: Schema.String.check(
            Schema.isTrimmed(),
            Schema.isLengthBetween(1, 200),
        ),
    }),
    Schema.Struct({
        mode: Schema.Literal('recover-admin'),
        userId: Schema.Int.check(
            Schema.isBetween({
                minimum: 1,
                maximum: Number.MAX_SAFE_INTEGER,
            }),
        ),
    }),
]);

export type PublicCeremonyRoute =
    | 'authenticationOptions'
    | 'authenticationVerify'
    | 'accessRegistrationOptions'
    | 'accessRegistrationVerify'
    | 'devLogin';

export interface PublicCeremonyCheckInput {
    readonly route: PublicCeremonyRoute;
    readonly remoteIp?: string;
}

export interface AuthRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Auth, unknown>;
    /** Seam for a later Workers Rate Limiting binding. */
    readonly checkPublicCeremony?: (
        input: PublicCeremonyCheckInput,
    ) => Effect.Effect<void, RateLimited>;
}

const provideAuth = servicesPerEnv(requestLayer);

/**
 * The auth runtime of `env`, built once per env. For routes that are not
 * on `apiRoutes` yet; the D1 argument is no longer used.
 */
export const makeDefaultAuthRuntime = (env: Env, _d1?: D1) =>
    Auth.pipe(provideAuth(env));

const failure = (
    code: ApiFailure['code'],
    message: string,
    status: number,
): ApiFailure => ({ code, message, status });

/** The JSON error for the auth-specific errors. */
const authFailure = (error: unknown): ApiFailure | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    switch (Reflect.get(error, '_tag')) {
        case 'AuthenticationFailed':
            return failure(
                'authentication_failed',
                'Authentication failed',
                401,
            );
        case 'TurnstileInputError':
        case 'TurnstileRejectedError':
            return failure(
                'human_verification_failed',
                'Human verification failed',
                400,
            );
        case 'AccessLinkInvalid':
            return failure(
                'access_link_invalid',
                'Access link is invalid or expired',
                400,
            );
        case 'DevLoginUserNotFound':
            return failure(
                'not_found',
                'No local user with that username',
                404,
            );
        case 'AuthConflict':
            return failure('conflict', 'Conflict', 409);
        case 'RateLimited':
            return failure('rate_limited', 'Too many requests', 429);
        case 'TurnstileRequestError':
        case 'TurnstileResponseError':
            return failure('service_unavailable', 'Service unavailable', 503);
        default:
            return undefined;
    }
};

const errorResponse = (error: unknown) =>
    apiErrorResponse(authFailure(error) ?? apiFailure(error));

const appendCookie = (headers: Headers, cookie: CookieValue) =>
    headers.append(
        'set-cookie',
        generateCookie(cookie.name, cookie.value, {
            expires: new Date(cookie.expiresAt),
            httpOnly: cookie.httpOnly,
            secure: cookie.secure,
            sameSite: cookie.sameSite,
            path: cookie.path,
        }),
    );

/** A signed-in response: the session body and both cookies. */
const sessionResponse = (result: {
    readonly user: AuthUser;
    readonly expiresAt: number;
    readonly cookies: SessionCookieMaterial;
}) => {
    const headers = new Headers();
    appendCookie(headers, result.cookies.session);
    appendCookie(headers, result.cookies.csrf);
    return jsonResponse(
        AuthenticatedSessionResponse,
        {
            authenticated: true,
            user: result.user,
            expiresAt: result.expiresAt,
        },
        200,
        headers,
    );
};

const mediaType = (request: Request) =>
    request.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase();

const remoteIp = (request: Request) =>
    request.headers.get('CF-Connecting-IP') ?? undefined;

export const registerAuthRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: AuthRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const services = dependencies.services ?? requestLayer;
    const provideServices = servicesPerEnv(services);
    const checkPublicCeremony =
        dependencies.checkPublicCeremony ?? (() => Effect.void);

    type Context = HonoContext<{ Bindings: Env }>;
    /** Runs `handler` with the auth runtime, outside a session. */
    const handle =
        (
            handler: (
                auth: AuthRuntime,
                context: Context,
            ) => Effect.Effect<Response, unknown>,
        ) =>
        (context: Context) =>
            runRequest(
                context.req.raw,
                Effect.flatMap(Auth, (auth) => handler(auth, context)).pipe(
                    provideServices(context.env),
                ),
                errorResponse,
            );

    /**
     * A sign-in ceremony: a same-origin JSON POST that passes the public
     * ceremony check before its body is read.
     */
    const ceremony =
        <S extends Schema.ConstraintDecoder<unknown>>(
            route: PublicCeremonyRoute,
            schema: S,
            run: (
                auth: AuthRuntime,
                body: S['Type'],
                remoteIp: string | undefined,
            ) => Effect.Effect<Response, unknown>,
        ) =>
        (auth: AuthRuntime, context: Context) => {
            const request = context.req.raw;
            if (
                request.headers.get('Origin') !== auth.config.origin ||
                mediaType(request) !== 'application/json'
            ) {
                return Effect.fail(new CsrfInvalid());
            }
            const ip = remoteIp(request);
            return checkPublicCeremony({
                route,
                ...(ip === undefined ? {} : { remoteIp: ip }),
            }).pipe(
                Effect.andThen(
                    decodeJsonBody(request, schema, MAX_JSON_BODY_BYTES),
                ),
                Effect.flatMap((body) => run(auth, body, ip)),
            );
        };

    app.get(
        '/api/auth/config',
        handle(({ config, service }) =>
            Effect.gen(function* () {
                // Usernames are only listed while the local development
                // login is enabled.
                const devLoginUsernames = config.devLoginEnabled
                    ? {
                          devLoginUsernames: [
                              ...(yield* service.devLoginUsernames()),
                          ],
                      }
                    : {};
                return yield* jsonResponse(AuthConfigResponse, {
                    turnstileSiteKey: config.turnstileSiteKey,
                    devLoginEnabled: config.devLoginEnabled,
                    ...devLoginUsernames,
                });
            }),
        ),
    );

    app.get(
        '/api/auth/session',
        handle(({ config, service }, context) =>
            service
                .authenticateSession(
                    getCookie(context, config.sessionCookie.name),
                )
                .pipe(
                    Effect.flatMap((session) =>
                        jsonResponse(AuthenticatedSessionResponse, {
                            authenticated: true,
                            user: session.user,
                            expiresAt: session.expiresAt,
                        }),
                    ),
                    Effect.catchTag('Unauthenticated', () =>
                        jsonResponse(UnauthenticatedSessionResponse, {
                            authenticated: false,
                        }),
                    ),
                ),
        ),
    );

    app.post(
        '/api/auth/authentication/options',
        handle(
            ceremony(
                'authenticationOptions',
                AuthenticationOptionsRequest,
                ({ service }, body, ip) =>
                    service
                        .authenticationOptions({ ...body, remoteIp: ip })
                        .pipe(
                            Effect.flatMap((options) =>
                                jsonResponse(
                                    AuthenticationOptionsResponse,
                                    options,
                                ),
                            ),
                        ),
            ),
        ),
    );
    app.post(
        '/api/auth/authentication/verify',
        handle(
            ceremony(
                'authenticationVerify',
                AuthenticationVerifyRequest,
                ({ service }, body, ip) =>
                    service
                        .verifyAuthentication({ ...body, remoteIp: ip })
                        .pipe(Effect.flatMap(sessionResponse)),
            ),
        ),
    );
    app.post(
        '/api/auth/access/registration/options',
        handle(
            ceremony(
                'accessRegistrationOptions',
                AccessRegistrationOptionsRequest,
                ({ service }, body, ip) =>
                    service
                        .accessRegistrationOptions({ ...body, remoteIp: ip })
                        .pipe(
                            Effect.flatMap((options) =>
                                jsonResponse(
                                    RegistrationOptionsResponse,
                                    options,
                                ),
                            ),
                        ),
            ),
        ),
    );
    app.post(
        '/api/auth/access/registration/verify',
        handle(
            ceremony(
                'accessRegistrationVerify',
                AccessRegistrationVerifyRequest,
                ({ service }, body, ip) =>
                    service
                        .accessRegistrationVerify({ ...body, remoteIp: ip })
                        .pipe(Effect.flatMap(sessionResponse)),
            ),
        ),
    );

    // Passkey-free login for local development. When disabled it answers
    // exactly like an unknown route, before any other check.
    const devLogin = ceremony(
        'devLogin',
        DevLoginRequest,
        ({ service }, body) =>
            service.devLogin(body).pipe(Effect.flatMap(sessionResponse)),
    );
    app.post(
        '/api/auth/dev-login',
        handle((auth, context) =>
            auth.config.devLoginEnabled
                ? devLogin(auth, context)
                : Effect.promise(async () => context.notFound()),
        ),
    );

    app.post(
        '/api/auth/operator/access-link',
        handle(({ operator }, context) => {
            const request = context.req.raw;
            if (
                mediaType(request) !== 'application/json' ||
                operator === undefined
            ) {
                return Effect.fail(new ValidationError());
            }
            return decodeJsonBody(
                request,
                OperatorAccessRequest,
                MAX_JSON_BODY_BYTES,
            ).pipe(
                Effect.flatMap((body) =>
                    operator.createAccessLink(
                        request.headers.get('Authorization') ?? undefined,
                        body,
                    ),
                ),
                Effect.flatMap((link) =>
                    jsonResponse(AccessLinkResponse, link, 201),
                ),
            );
        }),
    );

    const routes = apiRoutes({
        app,
        services,
        maxBodyBytes: MAX_JSON_BODY_BYTES,
        failure: authFailure,
    });

    routes.post(
        '/api/auth/logout',
        { body: EmptyJsonObject },
        ({ cookie, responseHeaders }) =>
            Effect.gen(function* () {
                const { config, service } = yield* Auth;
                const cookies = yield* service.revokeSession(
                    cookie(config.sessionCookie.name),
                );
                appendCookie(responseHeaders, cookies.session);
                appendCookie(responseHeaders, cookies.csrf);
            }),
    );

    routes.get(
        '/api/auth/passkeys',
        { response: PasskeyListResponse },
        ({ session }) =>
            Auth.pipe(
                Effect.flatMap(({ service }) => service.listPasskeys(session)),
            ),
    );
    routes.post(
        '/api/auth/passkeys/registration/options',
        {
            body: PasskeyRegistrationOptionsRequest,
            response: RegistrationOptionsResponse,
        },
        ({ request, session, body }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.passkeyRegistrationOptions(session, {
                    ...body,
                    remoteIp: remoteIp(request),
                }),
            ),
    );
    routes.post(
        '/api/auth/passkeys/registration/verify',
        {
            body: PasskeyRegistrationVerifyRequest,
            response: PasskeyResponse,
            status: 201,
        },
        ({ request, session, body }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.passkeyRegistrationVerify(session, {
                    ...body,
                    remoteIp: remoteIp(request),
                }),
            ),
    );
    routes.delete(
        '/api/auth/passkeys/:id',
        { ids: ['id'] },
        ({ session, ids }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.deletePasskey(session, ids.id),
            ),
    );

    routes.post(
        '/api/auth/admin/enrollment-links',
        {
            body: CreateEnrollmentLinkRequest,
            response: AccessLinkResponse,
            status: 201,
        },
        ({ session, body }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.createEnrollmentLink(session, body),
            ),
    );
    routes.post(
        '/api/auth/admin/users/:id/recovery-links',
        {
            ids: ['id'],
            body: CreateRecoveryLinkRequest,
            response: AccessLinkResponse,
            status: 201,
        },
        ({ session, ids }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.createRecoveryLink(session, ids.id),
            ),
    );
    routes.delete(
        '/api/auth/admin/access-links/:id',
        { ids: ['id'] },
        ({ session, ids }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.revokeAccessLink(session, ids.id),
            ),
    );

    routes.get(
        '/api/auth/app-tokens',
        { response: AppTokenListResponse },
        ({ session }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.listAppTokens(session),
            ),
    );
    routes.post(
        '/api/auth/app-tokens',
        {
            body: CreateAppTokenRequest,
            response: CreatedAppTokenResponse,
            status: 201,
        },
        ({ session, body }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.createAppToken(session, body),
            ),
    );
    routes.delete(
        '/api/auth/app-tokens/:id',
        { ids: ['id'] },
        ({ session, ids }) =>
            Effect.flatMap(Auth, ({ service }) =>
                service.revokeAppToken(session, ids.id),
            ),
    );

    return app;
};
