import { ApiErrorResponse, FaviconRefreshResponse } from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import type {
    AuthenticatedSession,
    AuthRuntime,
    AuthService,
} from '../auth/service';
import { Auth } from '../http/route';
import { type FaviconAsset, FaviconAssets } from './assets';
import { FaviconRefreshLimiter, registerFaviconRoutes } from './routes';
import { Favicons } from './service';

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
type AssetFinder = (hash: string) => Promise<FaviconAsset | null>;

const app = (
    rateSuccess = true,
    enabled = true,
    assets?: {
        readonly find: AssetFinder;
        readonly cache: Pick<Cache, 'match' | 'put'>;
    },
) => {
    const hono = new Hono<{ Bindings: Env }>();
    const auth: AuthRuntime = {
        config,
        service: {
            authenticateSession: () => Effect.succeed(session),
            authorizeMutation: () => Effect.void,
        } as unknown as AuthService,
    };
    const findOwned = (_userId: number, feedId: number) =>
        Effect.succeed({
            feedId,
            faviconUrl: 'https://publisher.example/icon.png',
            faviconAssetHash: 'a'.repeat(64),
            faviconUpdatedAt: 1_000,
        });
    const refreshNow = vi.fn(
        (_feed: { feedId: number; faviconUpdatedAt: number | null }) =>
            Effect.void,
    );
    registerFaviconRoutes(hono, {
        enabled: () => enabled,
        services: () =>
            Layer.mergeAll(
                Layer.succeed(Auth, auth),
                Layer.succeed(Favicons, {
                    findOwned,
                    refreshNow,
                } as unknown as Favicons['Service']),
                Layer.succeed(FaviconRefreshLimiter, {
                    limit: () => Promise.resolve({ success: rateSuccess }),
                }),
            ),
        ...(assets === undefined
            ? {}
            : {
                  assets: () =>
                      Layer.succeed(FaviconAssets, {
                          find: (hash: string) =>
                              Effect.promise(() => assets.find(hash)),
                      } as unknown as FaviconAssets['Service']),
                  cache: assets.cache,
              }),
    });
    return { hono, refreshNow };
};
const decode = async <S extends Schema.ConstraintDecoder<unknown>>(
    response: Response,
    schema: S,
): Promise<S['Type']> =>
    Schema.decodeUnknownSync(schema)(await response.json());
const request = () => ({
    method: 'POST',
    headers: {
        Cookie: `${config.sessionCookie.name}=session; ${config.csrfCookie.name}=csrf`,
        Origin: origin,
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf',
    },
});

describe('favicon routes', () => {
    it('starts a refresh and returns only the opaque owned favicon URL', async () => {
        const routes = app();
        const response = await routes.hono.request(
            '/api/feeds/12/favicon/refresh',
            request(),
        );

        expect(response.status).toBe(202);
        const rawBody = await response.clone().text();
        await expect(decode(response, FaviconRefreshResponse)).resolves.toEqual(
            {
                feedId: 12,
                faviconUrl: `/api/public/favicons/v1/${'a'.repeat(64)}.png`,
            },
        );
        expect(rawBody).not.toContain('publisher.example');
        expect(routes.refreshNow).toHaveBeenCalledWith(
            expect.objectContaining({ feedId: 12, faviconUpdatedAt: 1_000 }),
        );
    });

    it('serves durable assets through a public immutable edge cache', async () => {
        const hash = 'b'.repeat(64);
        const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);
        const find = vi.fn<AssetFinder>(async () => ({
            bytes: png,
            contentType: 'image/png',
        }));
        let cached: Response | undefined;
        const match = vi.fn(async () => cached?.clone());
        const put = vi.fn(async (_request: Request, response: Response) => {
            cached = response.clone();
        });
        const current = app(true, true, {
            find,
            cache: { match, put },
        });

        const first = await current.hono.request(
            `/api/public/favicons/v1/${hash}.png`,
        );
        expect(first.status).toBe(200);
        expect(first.headers.get('content-type')).toBe('image/png');
        expect(first.headers.get('cache-control')).toBe(
            'public, max-age=31536000, immutable',
        );
        expect(first.headers.get('etag')).toBe(`"${hash}"`);
        expect(new Uint8Array(await first.arrayBuffer())).toEqual(png);

        const second = await current.hono.request(
            `/api/public/favicons/v1/${hash}.png`,
        );
        expect(second.status).toBe(200);
        expect(find).toHaveBeenCalledTimes(1);
        expect(put).toHaveBeenCalledTimes(1);
        expect(match).toHaveBeenCalledTimes(2);

        const invalid = await current.hono.request(
            '/api/public/favicons/v1/not-a-hash.png',
        );
        expect(invalid.status).toBe(404);
        expect(invalid.headers.get('cache-control')).toBe('no-store');
    });

    it('serves sanitized SVGs through sandboxed responses', async () => {
        const hash = 'c'.repeat(64);
        const svg = new TextEncoder().encode(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"/>',
        );
        const current = app(true, true, {
            find: async () => ({ bytes: svg, contentType: 'image/svg+xml' }),
            cache: {
                match: vi.fn(async () => undefined),
                put: vi.fn(async () => undefined),
            },
        });

        const response = await current.hono.request(
            `/api/public/favicons/v1/${hash}.png`,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/svg+xml');
        expect(response.headers.get('content-security-policy')).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        // MCP App views load favicons in <img> from the host's origin.
        expect(response.headers.get('cross-origin-resource-policy')).toBe(
            'cross-origin',
        );
        expect(response.headers.get('referrer-policy')).toBe('no-referrer');
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(svg);
    });

    it('serves edge-cached SVGs with the current cross-origin policy', async () => {
        const hash = 'd'.repeat(64);
        const svg = new TextEncoder().encode(
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"/>',
        );
        const find = vi.fn<AssetFinder>(async () => null);
        // An entry cached before the policy changed.
        const stale = new Response(svg, {
            headers: {
                'cache-control': 'public, max-age=31536000, immutable',
                'content-type': 'image/svg+xml',
                etag: `"${hash}"`,
                'referrer-policy': 'no-referrer',
                'x-content-type-options': 'nosniff',
                'content-security-policy':
                    "default-src 'none'; style-src 'unsafe-inline'; sandbox",
                'cross-origin-resource-policy': 'same-origin',
            },
        });
        const current = app(true, true, {
            find,
            cache: {
                match: vi.fn(async () => stale.clone()),
                put: vi.fn(async () => undefined),
            },
        });

        const response = await current.hono.request(
            `/api/public/favicons/v1/${hash}.png`,
        );

        expect(response.status).toBe(200);
        expect(find).not.toHaveBeenCalled();
        expect(response.headers.get('cross-origin-resource-policy')).toBe(
            'cross-origin',
        );
        expect(response.headers.get('content-security-policy')).toBe(
            "default-src 'none'; style-src 'unsafe-inline'; sandbox",
        );
        expect(response.headers.get('x-content-type-options')).toBe('nosniff');
        expect(response.headers.get('etag')).toBe(`"${hash}"`);
        expect(new Uint8Array(await response.arrayBuffer())).toEqual(svg);
    });

    it('rejects invalid ids and rate-limited refreshes safely', async () => {
        const invalid = await app().hono.request(
            '/api/feeds/not-an-id/favicon/refresh',
            request(),
        );
        expect(invalid.status).toBe(404);

        const limited = await app(false).hono.request(
            '/api/feeds/12/favicon/refresh',
            request(),
        );
        expect(limited.status).toBe(429);
        await expect(decode(limited, ApiErrorResponse)).resolves.toMatchObject({
            error: { code: 'rate_limited' },
        });
    });

    it('rejects manual refresh before lookup when maintenance is disabled', async () => {
        const disabled = app(true, false);
        const response = await disabled.hono.request(
            '/api/feeds/12/favicon/refresh',
            request(),
        );

        expect(response.status).toBe(503);
        await expect(decode(response, ApiErrorResponse)).resolves.toMatchObject(
            {
                error: {
                    code: 'service_unavailable',
                    message: 'Favicon refresh is disabled',
                },
            },
        );
        expect(disabled.refreshNow).not.toHaveBeenCalled();
    });
});
