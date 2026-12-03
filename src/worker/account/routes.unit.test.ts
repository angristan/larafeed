import {
    AccountActionResponse,
    AccountProfile,
    ApiErrorResponse,
} from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import { TestClock } from 'effect/testing';
import { Hono } from 'hono';
import { describe, expect, it } from 'vitest';

import type { AuthConfig } from '../auth/config';
import { Forbidden } from '../auth/errors';
import type { AuthRuntime } from '../auth/routes';
import type { AuthenticatedSession, AuthService } from '../auth/service';
import { Auth } from '../http/route';
import { AccountConflict, AccountValidationError } from './errors';
import { AccountRepository } from './repository';
import { registerAccountRoutes } from './routes';
import {
    Account,
    type AccountService,
    FRESH_AUTHENTICATION_WINDOW_MS,
} from './service';

const origin = 'https://larafeed-test.stanislas.cloud';
const config = {
    environment: 'test',
    rpId: 'larafeed-test.stanislas.cloud',
    origin,
    rpName: 'Larafeed test',
    challengeTtlMs: 120_000,
    sessionTtlMs: 3_600_000,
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
} satisfies AuthConfig;
const session: AuthenticatedSession = {
    sessionId: 1,
    user: { id: 7, username: 'reader', displayName: 'Reader', isAdmin: false },
    expiresAt: 2_000_000_000_000,
    csrfTokenHash: new Uint8Array(32),
};
const profile = AccountProfile.make({
    id: 7,
    username: 'reader',
    email: 'reader@example.test',
    displayName: 'Reader',
    isAdmin: false,
    createdAt: 1,
});

const app = () => {
    const hono = new Hono<{ Bindings: Env }>();
    const auth: AuthRuntime = {
        config,
        service: {
            authenticateSession: () => Effect.succeed(session),
            authorizeMutation: () => Effect.void,
        } as unknown as AuthService,
    };
    const service = {
        getProfile: () => Effect.succeed(profile),
        updateProfile: (
            _session: AuthenticatedSession,
            input: { readonly email: string; readonly displayName: string },
        ) =>
            input.email === 'invalid'
                ? Effect.fail(new AccountValidationError({ field: 'email' }))
                : input.email === 'duplicate@example.test'
                  ? Effect.fail(new AccountConflict({ field: 'email' }))
                  : Effect.succeed(
                        AccountProfile.make({
                            ...profile,
                            email: input.email,
                            displayName: input.displayName,
                        }),
                    ),
        deleteAccount: () =>
            Effect.succeed(AccountActionResponse.make({ success: true })),
        adminOverview: () => Effect.fail(new Forbidden()),
    } as unknown as AccountService;
    registerAccountRoutes(hono, {
        services: () =>
            Layer.merge(
                Layer.succeed(Auth, auth),
                Layer.succeed(Account, service),
            ),
    });
    return hono;
};
const freshAuthApp = (createdAt: number) => {
    const currentTime = 2_000_000_000_000;
    const hono = new Hono<{ Bindings: Env }>();
    const auth: AuthRuntime = {
        config,
        service: {
            authenticateSession: () =>
                Effect.succeed({ ...session, createdAt }),
            authorizeMutation: () => Effect.void,
        } as unknown as AuthService,
    };
    const accountRepository = {
        wipeReaderData: () => Effect.void,
        deleteAccount: () => Effect.void,
    } as unknown as AccountRepository['Service'];
    const clockAtCurrentTime = Layer.effectDiscard(
        TestClock.setTime(currentTime),
    ).pipe(Layer.provideMerge(TestClock.layer()));
    registerAccountRoutes(hono, {
        services: () =>
            Layer.mergeAll(
                Layer.succeed(Auth, auth),
                Layer.effect(Account, Account.make).pipe(
                    Layer.provide(
                        Layer.succeed(AccountRepository, accountRepository),
                    ),
                ),
                clockAtCurrentTime,
            ),
    });
    return hono;
};
const destructiveRequest = (method: 'POST' | 'DELETE') => ({
    method,
    headers: {
        Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
        Origin: origin,
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf',
    },
    body: JSON.stringify({ confirmation: 'reader' }),
});
const decode = async <S extends Schema.ConstraintDecoder<unknown>>(
    response: Response,
    schema: S,
): Promise<S['Type']> =>
    Schema.decodeUnknownSync(schema)(await response.json());

describe('account routes', () => {
    it('returns the authenticated profile and updates typed fields', async () => {
        const get = await app().request('/api/account', {
            headers: { Cookie: `${config.sessionCookie.name}=session` },
        });
        expect(get.status).toBe(200);
        await expect(decode(get, AccountProfile)).resolves.toMatchObject({
            username: 'reader',
        });

        const patch = await app().request('/api/account', {
            method: 'PATCH',
            headers: {
                Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
                Origin: origin,
                'Content-Type': 'application/json',
                'X-CSRF-Token': 'csrf',
            },
            body: JSON.stringify({
                email: 'updated@example.test',
                displayName: 'Updated',
            }),
        });
        expect(patch.status).toBe(200);
        await expect(decode(patch, AccountProfile)).resolves.toMatchObject({
            email: 'updated@example.test',
            displayName: 'Updated',
        });
    });

    it('returns field-specific profile validation errors', async () => {
        const request = (body: unknown) =>
            app().request('/api/account', {
                method: 'PATCH',
                headers: {
                    Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
                    Origin: origin,
                    'Content-Type': 'application/json',
                    'X-CSRF-Token': 'csrf',
                },
                body: JSON.stringify(body),
            });

        const email = await request({
            email: 'invalid',
            displayName: 'Reader',
        });
        expect(email.status).toBe(400);
        await expect(decode(email, ApiErrorResponse)).resolves.toMatchObject({
            error: {
                code: 'validation_error',
                message: 'Enter a valid email address',
            },
        });

        const duplicateEmail = await request({
            email: 'duplicate@example.test',
            displayName: 'Reader',
        });
        expect(duplicateEmail.status).toBe(409);
        await expect(
            decode(duplicateEmail, ApiErrorResponse),
        ).resolves.toMatchObject({
            error: {
                code: 'conflict',
                message: 'Email address is already in use',
            },
        });

        const displayName = await request({
            email: 'reader@example.test',
            displayName: 'x'.repeat(256),
        });
        expect(displayName.status).toBe(400);
        await expect(
            decode(displayName, ApiErrorResponse),
        ).resolves.toMatchObject({
            error: {
                code: 'validation_error',
                message: 'Display name must be between 1 and 255 characters',
            },
        });
    });

    it('rejects direct destructive calls unless the session is fresh', async () => {
        const currentTime = 2_000_000_000_000;
        const staleApp = freshAuthApp(
            currentTime - FRESH_AUTHENTICATION_WINDOW_MS - 1,
        );

        for (const [path, method] of [
            ['/api/account/wipe', 'POST'],
            ['/api/account', 'DELETE'],
        ] as const) {
            const stale = await staleApp.request(
                path,
                destructiveRequest(method),
            );
            expect(stale.status).toBe(403);
            await expect(
                decode(stale, ApiErrorResponse),
            ).resolves.toMatchObject({
                error: {
                    code: 'forbidden',
                    message: 'Fresh authentication required',
                },
            });
        }

        const fresh = await freshAuthApp(currentTime).request(
            '/api/account/wipe',
            destructiveRequest('POST'),
        );
        expect(fresh.status).toBe(200);
    });

    it('clears secure cookies after account deletion', async () => {
        const result = await app().request('/api/account', {
            method: 'DELETE',
            headers: {
                Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
                Origin: origin,
                'Content-Type': 'application/json',
                'X-CSRF-Token': 'csrf',
            },
            body: JSON.stringify({ confirmation: 'reader' }),
        });

        expect(result.status).toBe(200);
        const cookies = result.headers.getSetCookie().join('\n');
        expect(cookies).toContain(`${config.sessionCookie.name}=`);
        expect(cookies).toContain(`${config.csrfCookie.name}=`);
        expect(cookies).toContain('Secure');
        expect(cookies).toContain('Max-Age=0');
    });

    it('rejects excess input and maps non-admin access safely', async () => {
        const invalid = await app().request('/api/account', {
            method: 'PATCH',
            headers: {
                Cookie: `${config.sessionCookie.name}=session`,
                Origin: origin,
                'Content-Type': 'application/json',
                'X-CSRF-Token': 'csrf',
            },
            body: JSON.stringify({
                email: 'reader@example.test',
                displayName: 'Reader',
                isAdmin: true,
            }),
        });
        expect(invalid.status).toBe(400);
        await expect(decode(invalid, ApiErrorResponse)).resolves.toMatchObject({
            error: { code: 'validation_error' },
        });

        const forbidden = await app().request('/api/admin/overview', {
            headers: { Cookie: `${config.sessionCookie.name}=session` },
        });
        expect(forbidden.status).toBe(403);
        await expect(
            decode(forbidden, ApiErrorResponse),
        ).resolves.toMatchObject({
            error: { code: 'forbidden' },
        });
    });
});
