import { SELF } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '../app';
import { sha256Bytes } from './crypto';

const LOCAL_ORIGIN = 'http://localhost:5173';
const SESSION_COOKIE = 'larafeed-development-session';
const CSRF_COOKIE = 'larafeed-development-csrf';
const now = Date.now();

type Bindings = Record<string, unknown>;

/** A valid local development setup with the dev login flag on. */
const devEnv = (overrides: Bindings = {}): Env =>
    ({
        ...env,
        AUTH_ENVIRONMENT: 'development',
        AUTH_ORIGIN: LOCAL_ORIGIN,
        TURNSTILE_ENABLED: 'false',
        AUTH_DEV_LOGIN_ENABLED: 'true',
        ...overrides,
    }) as Env;

const withoutFlag = (): Env => {
    const { AUTH_DEV_LOGIN_ENABLED: _flag, ...rest } = devEnv() as Env &
        Bindings;
    return rest as Env;
};

const app = createApp();

const send = (
    path: string,
    bindings: Env,
    init: RequestInit = {},
): Promise<Response> =>
    Promise.resolve(
        app.fetch(new Request(`${LOCAL_ORIGIN}${path}`, init), bindings),
    );

const publicPost = (
    body: unknown,
    headers: Record<string, string> = {},
): RequestInit => ({
    method: 'POST',
    headers: {
        Origin: LOCAL_ORIGIN,
        'Content-Type': 'application/json',
        ...headers,
    },
    body: JSON.stringify(body),
});

const devLogin = (
    bindings: Env,
    body: unknown,
    headers?: Record<string, string>,
) => send('/api/auth/dev-login', bindings, publicPost(body, headers));

const insertUser = (
    id: number,
    username: string,
    options: { readonly disabled?: boolean } = {},
) =>
    env.DB.prepare(
        `INSERT INTO users (
            id, webauthn_user_handle, username, email, display_name,
            is_admin, disabled_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    )
        .bind(
            id,
            new Uint8Array(32).fill(id % 255),
            username,
            `${username}@example.test`,
            `User ${username}`,
            options.disabled === true ? now : null,
            now,
            now,
        )
        .run();

const count = (table: 'users' | 'sessions' | 'security_events') =>
    env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table}`).first<number>(
        'count',
    );

const cookieValue = (response: Response, name: string): string | undefined => {
    const header = response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`${name}=`));
    if (header === undefined) {
        return undefined;
    }
    const value = header.slice(name.length + 1).split(';', 1)[0] ?? '';
    return decodeURIComponent(value);
};

const setCookieHeader = (response: Response, name: string) =>
    response.headers
        .getSetCookie()
        .find((cookie) => cookie.startsWith(`${name}=`));

beforeEach(async () => {
    await env.DB.batch([
        env.DB.prepare('DELETE FROM security_events'),
        env.DB.prepare('DELETE FROM sessions'),
        env.DB.prepare('DELETE FROM users'),
    ]);
});

describe('local development login: disabled', () => {
    it('answers exactly like an unknown route when the flag is absent', async () => {
        await insertUser(9_100_001, 'reader');
        const bindings = withoutFlag();

        const response = await devLogin(bindings, { username: 'reader' });
        const unknown = await send(
            '/api/auth/no-such-route',
            bindings,
            publicPost({ username: 'reader' }),
        );

        expect(response.status).toBe(404);
        expect(response.status).toBe(unknown.status);
        expect(response.headers.get('content-type')).toBe(
            unknown.headers.get('content-type'),
        );
        expect(response.headers.getSetCookie()).toEqual([]);
        await expect(response.text()).resolves.toBe(await unknown.text());
        await expect(count('sessions')).resolves.toBe(0);
    });

    it('answers 404 before the same-origin check', async () => {
        const response = await send('/api/auth/dev-login', withoutFlag(), {
            method: 'POST',
            body: '{}',
        });

        expect(response.status).toBe(404);
    });

    it('answers 404 through the deployed Worker entrypoint', async () => {
        await insertUser(9_100_002, 'reader');
        const response = await SELF.fetch(
            `${env.AUTH_ORIGIN}/api/auth/dev-login`,
            publicPost({ username: 'reader' }, { Origin: env.AUTH_ORIGIN }),
        );
        const unknown = await SELF.fetch(
            `${env.AUTH_ORIGIN}/api/auth/no-such-route`,
            publicPost({ username: 'reader' }, { Origin: env.AUTH_ORIGIN }),
        );

        expect(response.status).toBe(404);
        await expect(response.text()).resolves.toBe(await unknown.text());
        await expect(count('sessions')).resolves.toBe(0);
    });

    it('does not announce the option or list usernames', async () => {
        await insertUser(9_100_003, 'reader');

        const response = await send('/api/auth/config', withoutFlag());

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toEqual({
            turnstileSiteKey: null,
            devLoginEnabled: false,
        });
    });

    it.each([
        // HTTPS loopback keeps the origin valid for production, so only the
        // dev login check can fail.
        [
            'outside development',
            {
                AUTH_ENVIRONMENT: 'production',
                AUTH_ORIGIN: 'https://localhost:8443',
            },
        ],
        ['on a non-loopback origin', { AUTH_ORIGIN: 'https://reader.example' }],
    ])(
        'refuses to serve auth when the flag is set %s',
        async (_, overrides) => {
            await insertUser(9_100_004, 'reader');
            const bindings = devEnv(overrides);
            const origin = String(bindings.AUTH_ORIGIN);

            const response = await app.fetch(
                new Request(
                    `${origin}/api/auth/dev-login`,
                    publicPost({ username: 'reader' }, { Origin: origin }),
                ),
                bindings,
            );
            const config = await app.fetch(
                new Request(`${origin}/api/auth/config`),
                bindings,
            );

            expect(response.status).toBe(500);
            expect(response.headers.getSetCookie()).toEqual([]);
            expect(config.status).toBe(500);
            await expect(count('sessions')).resolves.toBe(0);
        },
    );
});

describe('local development login: enabled', () => {
    it('signs in an existing user through the normal session path', async () => {
        await insertUser(9_100_010, 'reader');

        const response = await devLogin(devEnv(), { username: 'reader' });

        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        const body = await response.json<{
            authenticated: boolean;
            user: { id: number; username: string };
            expiresAt: number;
        }>();
        expect(body).toMatchObject({
            authenticated: true,
            user: { id: 9_100_010, username: 'reader' },
        });

        const sessionHeader = setCookieHeader(response, SESSION_COOKIE);
        expect(sessionHeader).toContain('HttpOnly');
        expect(sessionHeader).toContain('SameSite=Lax');
        expect(sessionHeader).toContain('Path=/');
        expect(setCookieHeader(response, CSRF_COOKIE)).not.toContain(
            'HttpOnly',
        );

        const token = cookieValue(response, SESSION_COOKIE);
        expect(token).toBeTruthy();
        const tokenHash = await Effect.runPromise(sha256Bytes(token ?? ''));
        const row = await env.DB.prepare(
            `SELECT user_id, expires_at, created_at FROM sessions
             WHERE token_hash = ? AND revoked_at IS NULL`,
        )
            .bind(tokenHash)
            .first<{
                user_id: number;
                expires_at: number;
                created_at: number;
            }>();
        expect(row?.user_id).toBe(9_100_010);
        expect((row?.expires_at ?? 0) - (row?.created_at ?? 0)).toBe(
            Number(env.AUTH_SESSION_TTL_SECONDS) * 1_000,
        );
        expect(row?.expires_at).toBe(body.expiresAt);

        const event = await env.DB.prepare(
            'SELECT user_id, kind, metadata_json FROM security_events',
        ).first<{ user_id: number; kind: string; metadata_json: string }>();
        expect(event).toEqual({
            user_id: 9_100_010,
            kind: 'authentication.dev_login_succeeded',
            metadata_json: '{"createdUser":false}',
        });

        const session = await send('/api/auth/session', devEnv(), {
            headers: { Cookie: `${SESSION_COOKIE}=${token}` },
        });
        await expect(session.json()).resolves.toMatchObject({
            authenticated: true,
            user: { username: 'reader' },
        });
    });

    it('lists enabled usernames in the auth config', async () => {
        await insertUser(9_100_011, 'reader');
        await insertUser(9_100_012, 'gone', { disabled: true });

        const response = await send('/api/auth/config', devEnv());

        await expect(response.json()).resolves.toEqual({
            turnstileSiteKey: null,
            devLoginEnabled: true,
            devLoginUsernames: ['reader'],
        });
    });

    it.each([
        ['no Origin', { 'Content-Type': 'application/json' }],
        [
            'another local origin',
            {
                Origin: 'http://localhost:5174',
                'Content-Type': 'application/json',
            },
        ],
        [
            'a non-JSON content type',
            { Origin: LOCAL_ORIGIN, 'Content-Type': 'text/plain' },
        ],
    ])('rejects %s like the other public auth POSTs', async (_, headers) => {
        await insertUser(9_100_013, 'reader');
        const post = (path: string) =>
            send(path, devEnv(), {
                method: 'POST',
                // A unique client address keeps the shared auth rate limiter
                // out of the reference request.
                headers: { ...headers, 'CF-Connecting-IP': '198.51.100.13' },
                body: JSON.stringify({ username: 'reader' }),
            });

        const response = await post('/api/auth/dev-login');
        const reference = await post('/api/auth/authentication/options');

        expect(response.status).toBe(403);
        expect(reference.status).toBe(403);
        const body = await response.json();
        expect(body).toEqual(await reference.json());
        expect(body).toMatchObject({ error: { code: 'csrf_invalid' } });
        expect(response.headers.getSetCookie()).toEqual([]);
        await expect(count('sessions')).resolves.toBe(0);
    });

    it('creates the first admin user when the database has no users', async () => {
        const response = await devLogin(devEnv(), { username: 'dev' });

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
            authenticated: true,
            user: { username: 'dev', displayName: 'Developer', isAdmin: true },
        });
        const user = await env.DB.prepare(
            'SELECT id, username, display_name, is_admin FROM users',
        ).first<{
            id: number;
            username: string;
            display_name: string;
            is_admin: number;
        }>();
        expect(user).toMatchObject({
            username: 'dev',
            display_name: 'Developer',
            is_admin: 1,
        });
        await expect(count('users')).resolves.toBe(1);
        const session = await env.DB.prepare(
            'SELECT COUNT(*) AS count FROM sessions WHERE user_id = ?',
        )
            .bind(user?.id)
            .first<number>('count');
        expect(session).toBe(1);
        expect(cookieValue(response, SESSION_COOKIE)).toBeTruthy();
        await expect(
            env.DB.prepare('SELECT metadata_json FROM security_events').first(
                'metadata_json',
            ),
        ).resolves.toBe('{"createdUser":true}');
    });

    it('does not create a user with another name on an empty database', async () => {
        const response = await devLogin(devEnv(), { username: 'alice' });

        expect(response.status).toBe(404);
        await expect(response.json()).resolves.toEqual({
            error: {
                code: 'not_found',
                message: 'No local user with that username',
            },
        });
        await expect(count('users')).resolves.toBe(0);
        await expect(count('sessions')).resolves.toBe(0);
    });

    it.each(['nobody', 'dev'])(
        'rejects the unknown username %j once users exist',
        async (username) => {
            await insertUser(9_100_020, 'reader');

            const response = await devLogin(devEnv(), { username });

            expect(response.status).toBe(404);
            await expect(response.json()).resolves.toEqual({
                error: {
                    code: 'not_found',
                    message: 'No local user with that username',
                },
            });
            expect(response.headers.getSetCookie()).toEqual([]);
            await expect(count('users')).resolves.toBe(1);
            await expect(count('sessions')).resolves.toBe(0);
            await expect(count('security_events')).resolves.toBe(0);
        },
    );

    it('does not sign in a disabled user', async () => {
        await insertUser(9_100_021, 'gone', { disabled: true });

        const response = await devLogin(devEnv(), { username: 'gone' });

        expect(response.status).toBe(404);
        await expect(count('sessions')).resolves.toBe(0);
    });

    it('rejects extra body fields', async () => {
        await insertUser(9_100_022, 'reader');

        const response = await devLogin(devEnv(), {
            username: 'reader',
            isAdmin: true,
        });

        expect(response.status).toBe(400);
        await expect(count('sessions')).resolves.toBe(0);
    });
});
