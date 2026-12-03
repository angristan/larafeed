import { Effect, Layer } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import type { AuthService } from '../auth/service';
import { Auth } from '../http/route';
import { OpmlRepository } from './repository';
import { registerOpmlRoutes } from './routes';
import { Opml, opmlImportEnabled } from './service';

const origin = 'https://larafeed-test.stanislas.cloud';
const config: AuthConfig = {
    environment: 'test',
    rpId: 'larafeed-test.stanislas.cloud',
    origin,
    rpName: 'Larafeed Test',
    challengeTtlMs: 300_000,
    sessionTtlMs: 2_592_000_000,
    turnstileSiteKey: 'site-key',
    turnstileSecretKey: 'secret-key',
    devLoginEnabled: false,
    sessionCookie: {
        name: '__Host-larafeed-test-session',
        httpOnly: true,
        secure: true,
        sameSite: 'Lax',
        path: '/',
    },
    csrfCookie: {
        name: '__Host-larafeed-test-csrf',
        httpOnly: false,
        secure: true,
        sameSite: 'Lax',
        path: '/',
    },
};

const response = {
    id: 10,
    state: 'processing' as const,
    filename: 'feeds.opml',
    totalItems: 200,
    succeededItems: 0,
    failedItems: 0,
    skippedItems: 0,
    startedAt: 1_000,
    completedAt: null,
    createdAt: 1_000,
    updatedAt: 1_000,
    errors: [],
};

const session = {
    sessionId: 1,
    user: {
        id: 2,
        username: 'owner',
        displayName: 'Owner',
        isAdmin: false,
    },
    expiresAt: 2_000_000_000_000,
    csrfTokenHash: new Uint8Array(32),
};

/**
 * The real OPML service, with `opml` methods replaced, over a stub
 * repository.
 */
const opmlApp = (input: {
    readonly auth: Partial<AuthService>;
    readonly opml?: Partial<Opml['Service']>;
    readonly repository?: Partial<OpmlRepository['Service']>;
    readonly importEnabled?: boolean;
    readonly limit?: RateLimit['limit'];
}) => {
    const app = new Hono<{ Bindings: Env }>();
    const opml = Opml.make({
        sendBatch: async () => undefined,
        discoverFeed: () => Effect.die('unexpected discovery'),
        rateLimiter: {
            limit: input.limit ?? (async () => ({ success: true })),
        },
        importEnabled: input.importEnabled ?? true,
    }).pipe(Effect.map((service) => ({ ...service, ...input.opml })));
    registerOpmlRoutes(app, {
        services: () =>
            Layer.mergeAll(
                Layer.succeed(Auth, {
                    config,
                    service: input.auth as AuthService,
                }),
                Layer.effect(Opml, opml),
            ).pipe(
                Layer.provideMerge(
                    Layer.succeed(
                        OpmlRepository,
                        input.repository as OpmlRepository['Service'],
                    ),
                ),
            ),
    });
    return app;
};

describe('OPML routes', () => {
    it('enables imports only for the exact rollout value', () => {
        expect(opmlImportEnabled({ OPML_IMPORT_ENABLED: 'true' })).toBe(true);
        expect(opmlImportEnabled({ OPML_IMPORT_ENABLED: 'false' })).toBe(false);
        expect(opmlImportEnabled({ OPML_IMPORT_ENABLED: 'TRUE' })).toBe(false);
    });

    it('rejects new imports before persistence when disabled', async () => {
        const createImport = vi.fn();
        const app = opmlApp({
            auth: {
                authenticateSession: () => Effect.succeed(session),
                authorizeMutation: () => Effect.succeed(undefined),
            },
            opml: { createImport },
            importEnabled: false,
        });

        const result = await app.request(
            '/api/opml/imports',
            {
                method: 'POST',
                headers: {
                    Origin: origin,
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': 'csrf',
                    Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
                },
                body: JSON.stringify({
                    opml: '<opml><body /></opml>',
                    filename: 'feeds.opml',
                }),
            },
            {} as Env,
        );

        expect(result.status).toBe(503);
        await expect(result.json()).resolves.toEqual({
            error: {
                code: 'service_unavailable',
                message: 'OPML imports are disabled',
            },
        });
        expect(createImport).not.toHaveBeenCalled();
    });

    it('requires session, CSRF, rate limit, and returns a typed import', async () => {
        const authenticateSession = vi.fn(() => Effect.succeed(session));
        const authorizeMutation = vi.fn(() => Effect.succeed(undefined));
        const createImport = vi.fn(() => Effect.succeed(response));
        const dispatchOutbox = vi.fn(() =>
            Effect.succeed({
                leased: 1,
                sent: 1,
                released: 0,
                ambiguous: 0,
            }),
        );
        const limit = vi.fn(() => Promise.resolve({ success: true }));
        const app = opmlApp({
            auth: { authenticateSession, authorizeMutation },
            opml: { createImport, dispatchOutbox },
            limit,
        });

        const result = await app.request(
            '/api/opml/imports',
            {
                method: 'POST',
                headers: {
                    Origin: origin,
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': 'csrf',
                    Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
                },
                body: JSON.stringify({
                    opml: '<opml><body><outline xmlUrl="https://example.test/rss" /></body></opml>',
                    filename: 'feeds.opml',
                }),
            },
            {} as Env,
        );

        expect(result.status).toBe(202);
        expect(result.headers.get('cache-control')).toBe('no-store');
        await expect(result.json()).resolves.toEqual(response);
        expect(authenticateSession).toHaveBeenCalledWith('session');
        expect(authorizeMutation).toHaveBeenCalledOnce();
        expect(limit).toHaveBeenCalledWith({ key: 'opml:create:2' });
        expect(createImport).toHaveBeenCalledWith(
            2,
            expect.stringContaining('<opml>'),
            'feeds.opml',
        );
        expect(dispatchOutbox).toHaveBeenCalledWith(200, response.id);
    });

    it('exports with the legacy feeds.opml filename', async () => {
        const app = opmlApp({
            auth: { authenticateSession: () => Effect.succeed(session) },
            opml: {
                exportOpml: () => Effect.succeed('<opml version="2.0" />'),
            },
        });

        for (const path of ['/api/opml/export', '/export']) {
            const result = await app.request(
                path,
                {
                    headers: {
                        Cookie: `${config.sessionCookie.name}=session`,
                    },
                },
                {} as Env,
            );

            expect(result.status).toBe(200);
            expect(result.headers.get('content-disposition')).toBe(
                'attachment; filename="feeds.opml"',
            );
            await expect(result.text()).resolves.toContain('<opml');
        }
    });

    it('returns not found instead of exposing another user import', async () => {
        const app = opmlApp({
            auth: { authenticateSession: () => Effect.succeed(session) },
            repository: { getImport: () => Effect.succeed(null) },
        });

        const result = await app.request(
            '/api/opml/imports/999',
            {
                headers: {
                    Cookie: `${config.sessionCookie.name}=session`,
                },
            },
            {} as Env,
        );

        expect(result.status).toBe(404);
        await expect(result.json()).resolves.toEqual({
            error: { code: 'not_found', message: 'Not found' },
        });
    });

    it('answers 503 when the rate limiter fails', async () => {
        const exportOpml = vi.fn(() => Effect.succeed('<opml />'));
        const app = opmlApp({
            auth: { authenticateSession: () => Effect.succeed(session) },
            opml: { exportOpml },
            limit: () => Promise.reject(new Error('limiter unavailable')),
        });

        const result = await app.request(
            '/api/opml/export',
            { headers: { Cookie: `${config.sessionCookie.name}=session` } },
            {} as Env,
        );

        expect(result.status).toBe(503);
        await expect(result.json()).resolves.toEqual({
            error: {
                code: 'service_unavailable',
                message: 'Service unavailable',
            },
        });
        expect(exportOpml).not.toHaveBeenCalled();
    });
});
