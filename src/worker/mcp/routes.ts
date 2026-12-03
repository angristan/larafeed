import { createMcpHandler } from '@modelcontextprotocol/server';
import { McpSettingsResponse, UpdateMcpSettingsRequest } from '@shared/http';
import { Cause, Effect, Layer } from 'effect';
import type { Context, Hono } from 'hono';
import { getCookie } from 'hono/cookie';

import type { AuthenticatedSession } from '../auth/service';
import type { Database } from '../db/database';
import { NotFound, ValidationError } from '../errors';
import { Auth, apiRoutes, requestLayer, servicesPerEnv } from '../http/route';
import { safeErrorClass } from '../observability';
import {
    type AuthorizeDependencies,
    handleAuthorizeGet,
    handleAuthorizePost,
} from './authorize';
import {
    deleteAllGrants,
    deleteGrant,
    findConnectedClient,
    listConnectedClients,
} from './grants';
import {
    AUTHORIZE_PATH,
    MCP_PATH,
    type McpOAuth,
    type McpResourceContext,
    makeMcpOAuth,
    REGISTER_PATH,
    TOKEN_PATH,
} from './oauth';
import { McpRepository } from './repository';
import { type McpToolServices, McpTools, makeMcpServer } from './server';

type McpContext = Context<{ Bindings: Env }>;
type McpServices = Auth | McpRepository;

export interface McpRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<McpServices, unknown>;
    /** The services of the MCP tools, built only to serve /mcp. */
    readonly tools?: (env: Env) => Layer.Layer<McpTools, unknown>;
}

/** The services of the OAuth and settings routes. */
export const mcpServices = (
    env: Env,
    base: Layer.Layer<Database | Auth, unknown> = requestLayer(env),
) => McpRepository.layer.pipe(Layer.provideMerge(base));

/**
 * The MCP tools. They need the reader, subscription and full-content
 * configuration, so a broken one must only take /mcp down, not OAuth
 * discovery, consent or the settings page.
 */
export const mcpToolServices = (
    env: Env,
    base: Layer.Layer<Database | Auth, unknown> = requestLayer(env),
) => McpTools.layer(env).pipe(Layer.provide(mcpServices(env, base)));

const NO_STORE_HEADERS = {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=UTF-8',
} as const;
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/u;

/** Serves one authenticated MCP request with a fresh, stateless server. */
const serveMcp = (
    tools: McpToolServices,
    request: Request,
    ctx: McpResourceContext,
): Promise<Response> => {
    const handler = createMcpHandler(
        () => makeMcpServer(tools, ctx.props.userId),
        {
            // Tools return one result and never stream progress.
            responseMode: 'json',
            onerror: (error) => {
                console.warn({
                    event: 'mcp.protocol.error',
                    errorClass: safeErrorClass(error),
                });
            },
        },
    );
    return handler.fetch(request, {
        authInfo: {
            token: ctx.auth.token,
            clientId: ctx.auth.clientId ?? '',
            scopes: ctx.auth.scope,
            ...(ctx.auth.expiresAt === undefined
                ? {}
                : { expiresAt: ctx.auth.expiresAt }),
            resource: new URL(ctx.auth.audience),
            resourceMetadataUrl: new URL(
                `/.well-known/oauth-protected-resource${MCP_PATH}`,
                ctx.auth.audience,
            ).href,
        },
    });
};

const fallbackExecutionContext = {
    waitUntil: () => {},
    passThroughOnException: () => {},
    props: {},
} as unknown as ExecutionContext;

// Hono throws when a request has no execution context (direct `app.request`
// calls in tests). The OAuth library only uses it for `waitUntil`.
const executionContext = (context: McpContext): ExecutionContext => {
    try {
        return context.executionCtx as ExecutionContext;
    } catch {
        return fallbackExecutionContext;
    }
};

const serviceUnavailable = (): Response =>
    new Response(
        '{"error":"temporarily_unavailable","error_description":"Service unavailable"}',
        { status: 503, headers: NO_STORE_HEADERS },
    );

const tooManyRegistrations = (): Response =>
    new Response(
        '{"error":"too_many_requests","error_description":"Too many requests"}',
        { status: 429, headers: { ...NO_STORE_HEADERS, 'retry-after': '60' } },
    );

export const registerMcpRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: McpRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const services = dependencies.services ?? mcpServices;
    const provide = servicesPerEnv(services);
    const provideTools = servicesPerEnv(dependencies.tools ?? mcpToolServices);
    const run = <A>(env: Env, effect: Effect.Effect<A, unknown, McpServices>) =>
        Effect.runPromise(effect.pipe(provide(env)));
    /**
     * Null when the env's services cannot be built. A failed build can be
     * a defect, such as a configuration check that throws.
     */
    const orNull = <A>(effect: Effect.Effect<A, unknown>) =>
        Effect.runPromise(
            effect.pipe(
                Effect.catchCause((cause) =>
                    Effect.sync(() => {
                        console.error({
                            event: 'mcp.runtime.unavailable',
                            errorClass: safeErrorClass(Cause.squash(cause)),
                        });
                        return null;
                    }),
                ),
            ),
        );

    // The OAuth servers are pure configuration, so build them once per
    // origin instead of on every request.
    const oauthByOrigin = new Map<string, McpOAuth>();
    const oauthFor = (origin: string): McpOAuth => {
        let oauth = oauthByOrigin.get(origin);
        if (oauth === undefined) {
            oauth = makeMcpOAuth({
                origin,
                hasAccess: (env, props) =>
                    run(
                        env,
                        McpRepository.use((mcp) =>
                            mcp.isConnectionActive(
                                props.userId,
                                props.connectionId,
                            ),
                        ),
                    ),
                handleMcp: async (request, env, ctx) => {
                    const tools = await orNull(
                        McpTools.pipe(provideTools(env)),
                    );
                    return tools === null
                        ? serviceUnavailable()
                        : serveMcp(tools, request, ctx);
                },
            });
            oauthByOrigin.set(origin, oauth);
        }
        return oauth;
    };
    const currentOAuth = Effect.map(Auth, (auth) =>
        oauthFor(auth.config.origin),
    );
    const oauthOrNull = (env: Env) => orNull(currentOAuth.pipe(provide(env)));

    // Protocol endpoints owned by the OAuth library: discovery metadata, the
    // MCP resource itself, token exchange, and dynamic client registration.
    const protocolRoute =
        (
            server: (
                oauth: McpOAuth,
            ) => McpOAuth['resourceServer' | 'authorizationServer'],
        ) =>
        async (context: McpContext) => {
            const oauth = await oauthOrNull(context.env);
            if (oauth === null) return serviceUnavailable();
            return server(oauth).fetch(
                context.req.raw,
                context.env,
                executionContext(context),
            );
        };
    const resourceRoute = protocolRoute((oauth) => oauth.resourceServer);
    const authorizationServerRoute = protocolRoute(
        (oauth) => oauth.authorizationServer,
    );

    app.all(MCP_PATH, resourceRoute);
    app.all('/.well-known/oauth-protected-resource', resourceRoute);
    app.all('/.well-known/oauth-protected-resource/*', resourceRoute);
    app.all(
        '/.well-known/oauth-authorization-server',
        authorizationServerRoute,
    );
    app.all(
        '/.well-known/oauth-authorization-server/*',
        authorizationServerRoute,
    );
    app.all(TOKEN_PATH, authorizationServerRoute);
    app.all(REGISTER_PATH, async (context) => {
        if (context.req.method === 'POST') {
            // Registration writes to KV and needs no account, so bound it per
            // client IP like the public passkey ceremonies.
            const outcome = await context.env.AUTH_RATE_LIMITER.limit({
                key: `oauth-register:${context.req.header('CF-Connecting-IP') ?? 'local'}`,
            });
            if (!outcome.success) return tooManyRegistrations();
        }
        return authorizationServerRoute(context);
    });

    const authorizeDependencies = (
        context: McpContext,
        oauth: McpOAuth,
    ): AuthorizeDependencies => ({
        oauth: oauth.authorizationServer.getOAuthApi(context.env),
        origin: oauth.issuer,
        authenticate: () =>
            run(
                context.env,
                Effect.gen(function* () {
                    const auth = yield* Auth;
                    return yield* auth.service
                        .authenticateSession(
                            getCookie(context, auth.config.sessionCookie.name),
                        )
                        .pipe(
                            Effect.map(
                                (session): AuthenticatedSession | null =>
                                    session,
                            ),
                            Effect.catchTag('Unauthenticated', () =>
                                Effect.succeed(null),
                            ),
                        );
                }),
            ),
        hasAccess: (userId) =>
            run(
                context.env,
                McpRepository.use((mcp) => mcp.hasAccess(userId)),
            ),
        createConnection: (userId, clientId) =>
            run(
                context.env,
                McpRepository.use((mcp) =>
                    mcp.createConnection(userId, clientId),
                ),
            ),
    });

    app.get(AUTHORIZE_PATH, async (context) => {
        const oauth = await oauthOrNull(context.env);
        if (oauth === null) return serviceUnavailable();
        return handleAuthorizeGet(
            context.req.raw,
            authorizeDependencies(context, oauth),
        );
    });
    app.post(AUTHORIZE_PATH, async (context) => {
        const oauth = await oauthOrNull(context.env);
        if (oauth === null) return serviceUnavailable();
        return handleAuthorizePost(
            context.req.raw,
            authorizeDependencies(context, oauth),
        );
    });

    // Settings API used by the React app.
    const route = apiRoutes({ app, services, maxBodyBytes: 1_024 });

    const settings = (env: Env, userId: number) =>
        Effect.gen(function* () {
            const oauth = yield* currentOAuth;
            const mcp = yield* McpRepository;
            const enabled = yield* mcp.hasAccess(userId);
            const clients = enabled
                ? yield* listConnectedClients(
                      oauth.authorizationServer.getOAuthApi(env),
                      userId,
                      yield* mcp.activeConnectionIds(userId),
                  )
                : [];
            return { enabled, endpointUrl: oauth.resource, clients };
        });

    route.get(
        '/api/mcp',
        { response: McpSettingsResponse },
        ({ env, session }) => settings(env, session.user.id),
    );

    route.put(
        '/api/mcp',
        { body: UpdateMcpSettingsRequest, response: McpSettingsResponse },
        ({ env, session, body }) =>
            Effect.gen(function* () {
                const userId = session.user.id;
                const mcp = yield* McpRepository;
                yield* mcp.setEnabled(userId, body.enabled);
                if (!body.enabled) {
                    // D1 already revoked every connection, so no token works
                    // and turning MCP on later does not revive them. Deleting
                    // the KV grants is cleanup; a failure only leaves dead
                    // records.
                    const oauth = yield* currentOAuth;
                    yield* deleteAllGrants(
                        oauth.authorizationServer.getOAuthApi(env),
                        userId,
                    ).pipe(
                        Effect.catch((error) =>
                            Effect.sync(() =>
                                console.warn({
                                    event: 'mcp.grants.cleanup_failed',
                                    errorClass: safeErrorClass(error),
                                }),
                            ),
                        ),
                    );
                }
                return yield* settings(env, userId);
            }),
    );

    route.delete(
        '/api/mcp/clients/:grantId',
        { response: McpSettingsResponse },
        ({ env, session, params }) =>
            Effect.gen(function* () {
                const grantId = params.grantId ?? '';
                if (!GRANT_ID_PATTERN.test(grantId)) {
                    return yield* new ValidationError();
                }
                const userId = session.user.id;
                const oauth =
                    (yield* currentOAuth).authorizationServer.getOAuthApi(env);
                const grant = yield* findConnectedClient(
                    oauth,
                    userId,
                    grantId,
                );
                if (grant === null) return yield* new NotFound();
                // Revoke in D1 first: it blocks every token at once, even if
                // a refresh racing this request writes the KV grant back.
                if (grant.connectionId !== null) {
                    yield* (yield* McpRepository).revokeConnection({
                        userId,
                        connectionId: grant.connectionId,
                        clientId: grant.clientId,
                    });
                }
                yield* deleteGrant(oauth, userId, grant.grantId);
                return yield* settings(env, userId);
            }),
    );

    return app;
};
