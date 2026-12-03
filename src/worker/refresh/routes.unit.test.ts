import { Effect, Layer } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import type { AuthService } from '../auth/service';
import { Auth } from '../http/route';
import { ManualRefreshCooldownError, RefreshAlreadyActiveError } from '../jobs';
import { ManualRefresh } from './manual';
import { registerRefreshRoutes } from './routes';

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

const session = {
    sessionId: 1,
    user: {
        id: 2,
        username: 'owner',
        displayName: 'Owner',
        isAdmin: true,
    },
    expiresAt: 2_000_000_000_000,
    csrfTokenHash: new Uint8Array(32),
};

const command = {
    operationId: 'feed-refresh:manual:generated',
    created: true,
    job: {
        id: 3,
        operationId: 'feed-refresh:manual:generated',
        feedId: 4,
        trigger: 'manual' as const,
        state: 'pending' as const,
        attemptCount: 0,
        maxAttempts: 8,
        availableAt: 1,
    },
};

const app = (
    request: ManualRefresh['Service']['request'],
    auth: Partial<AuthService> = {},
) => {
    const hono = new Hono<{ Bindings: Env }>();
    const service = {
        authenticateSession: () => Effect.succeed(session),
        authorizeMutation: () => Effect.void,
        ...auth,
    } as unknown as AuthService;
    registerRefreshRoutes(hono, {
        services: () =>
            Layer.merge(
                Layer.succeed(Auth, { config, service }),
                Layer.succeed(ManualRefresh, { request }),
            ),
    });
    return hono;
};

const post = (
    hono: Hono<{ Bindings: Env }>,
    path = '/api/feeds/4/refresh',
    { body = '{}', headers = {} as Record<string, string> } = {},
) =>
    hono.request(path, {
        method: 'POST',
        headers: {
            Origin: origin,
            'Content-Type': 'application/json',
            'X-CSRF-Token': 'csrf',
            Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
            ...headers,
        },
        body,
    });

describe('manual refresh route', () => {
    it('checks the session and CSRF, and returns the durable identity', async () => {
        const authenticateSession = vi.fn(() => Effect.succeed(session));
        const authorizeMutation = vi.fn(() => Effect.succeed(undefined));
        const request = vi.fn(() => Effect.succeed(command));

        const response = await post(
            app(request, { authenticateSession, authorizeMutation }),
            undefined,
            { headers: { 'Idempotency-Key': 'manual-click-1' } },
        );

        expect(response.status).toBe(202);
        expect(response.headers.get('cache-control')).toBe('no-store');
        await expect(response.json()).resolves.toEqual({
            jobId: 3,
            operationId: 'feed-refresh:manual:generated',
            state: 'pending',
        });
        expect(authenticateSession).toHaveBeenCalledWith('session');
        expect(authorizeMutation).toHaveBeenCalled();
        expect(request).toHaveBeenCalledWith(2, 4, 'manual-click-1');
    });

    it.each([
        {
            error: new RefreshAlreadyActiveError({ feedId: 4 }),
            status: 409,
            code: 'conflict',
            retry: false,
        },
        {
            error: new ManualRefreshCooldownError({
                feedId: 4,
                retryAt: Date.now() + 60_000,
            }),
            status: 429,
            code: 'rate_limited',
            retry: true,
        },
    ])(
        'returns typed $status admission failures',
        async ({ error, status, code, retry }) => {
            const response = await post(app(() => Effect.fail(error)));

            expect(response.status).toBe(status);
            await expect(response.json()).resolves.toMatchObject({
                error: { code },
            });
            expect(response.headers.has('retry-after')).toBe(retry);
        },
    );

    it.each([
        { body: '[]', status: 400 },
        { body: '{"force":true}', status: 400 },
        { body: `{"padding":"${'x'.repeat(2_000)}"}`, status: 413 },
    ])('accepts only an empty JSON object: $body', async ({ body, status }) => {
        const request = vi.fn(() => Effect.succeed(command));

        const response = await post(app(request), '/api/feeds/0/refresh', {
            body,
        });

        expect(response.status).toBe(status);
        expect(request).not.toHaveBeenCalled();
    });
});
