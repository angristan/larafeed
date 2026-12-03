import { Effect, Layer } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import { Unauthenticated } from '../auth/errors';
import type { AuthRuntime } from '../auth/routes';
import type { AuthenticatedSession, AuthService } from '../auth/service';
import { Auth } from '../http/route';
import { ImageSources } from './repository';
import {
    ArticleFullContent,
    ImageProxy,
    ImageRateLimiter,
    imagesEnabled,
    registerImageRoutes,
} from './routes';
import { type ImageService, makeImageService } from './service';

const config: AuthConfig = {
    environment: 'test',
    rpId: 'larafeed-test.stanislas.cloud',
    origin: 'https://larafeed-test.stanislas.cloud',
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
};
const session: AuthenticatedSession = {
    sessionId: 1,
    user: {
        id: 7,
        username: 'reader',
        displayName: 'Reader',
        isAdmin: false,
    },
    expiresAt: 2_000_000_000_000,
    csrfTokenHash: new Uint8Array(32),
};

const makeAuth = (
    authenticateSession: AuthService['authenticateSession'] = () =>
        Effect.succeed(session),
): AuthRuntime => ({
    config,
    service: { authenticateSession } as AuthService,
});

/** The services a route test provides, in one object. */
interface ImageRuntime {
    readonly auth: AuthRuntime;
    readonly repository: ImageSources['Service'];
    readonly service: ImageProxy['Service'];
    readonly rateLimit: (key: string) => Promise<{ readonly success: boolean }>;
    readonly fullContent?: ArticleFullContent['Service'];
}

const servicesOf = (runtime: ImageRuntime) =>
    Layer.mergeAll(
        Layer.succeed(Auth, runtime.auth),
        Layer.succeed(ImageSources, runtime.repository),
        Layer.succeed(ImageProxy, runtime.service),
        Layer.succeed(ImageRateLimiter, {
            limit: ({ key }: RateLimitOptions) => runtime.rateLimit(key),
        }),
        runtime.fullContent === undefined
            ? Layer.empty
            : Layer.succeed(ArticleFullContent, runtime.fullContent),
    );

const makeApp = (runtime: ImageRuntime) => {
    const app = new Hono<{ Bindings: Env }>();
    registerImageRoutes(app, {
        services: () => servicesOf(runtime),
    });
    return app;
};

const makeRuntime = (overrides: Partial<ImageRuntime> = {}) =>
    ({
        auth: makeAuth(),
        repository: {
            findOwnedFeedSource: () =>
                Effect.succeed({
                    faviconUrl: 'https://images.example.test/icon.png',
                }),
            findOwnedArticleSource: () =>
                Effect.succeed({
                    contentHtml:
                        '<img src="https://images.example.test/article.png">',
                    entryUrl: 'https://publisher.example.test/article',
                }),
            isEntryVisible: () => Effect.succeed(true),
        } as ImageSources['Service'],
        service: {
            transformFeedImage: async () =>
                new Response(new Uint8Array([1, 2, 3]).buffer, {
                    headers: { 'content-type': 'image/webp' },
                }),
            transformArticleImage: async () =>
                new Response(new Uint8Array([1, 2, 3]).buffer, {
                    headers: { 'content-type': 'image/webp' },
                }),
        } as ImageService,
        rateLimit: async () => ({ success: true }),
        ...overrides,
    }) satisfies ImageRuntime;

const get = {
    headers: {
        Cookie: `${config.sessionCookie.name}=session-secret`,
        Accept: 'image/webp,*/*',
    },
};

describe('feed image routes', () => {
    it('enables transforms only for the exact rollout value', () => {
        expect(imagesEnabled({ IMAGES_ENABLED: 'true' })).toBe(true);
        expect(imagesEnabled({ IMAGES_ENABLED: 'false' })).toBe(false);
        expect(imagesEnabled({ IMAGES_ENABLED: 'TRUE' })).toBe(false);
    });

    it('requires a web session before ownership or source lookup', async () => {
        const findOwnedFeedSource = vi.fn(() =>
            Effect.succeed({
                faviconUrl: 'https://should-not-fetch.test/a.png',
            }),
        );
        const transformFeedImage = vi.fn();
        const runtime = makeRuntime({
            auth: makeAuth(() => Effect.fail(new Unauthenticated())),
            repository: {
                ...makeRuntime().repository,
                findOwnedFeedSource,
            },
            service: {
                ...makeRuntime().service,
                transformFeedImage,
            },
        });

        const response = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
        );

        expect(response.status).toBe(401);
        expect(findOwnedFeedSource).not.toHaveBeenCalled();
        expect(transformFeedImage).not.toHaveBeenCalled();
        expect(response.headers.get('cache-control')).toBe('private, no-store');
    });

    it('returns not found without source fetch when subscription ownership fails', async () => {
        const findOwnedFeedSource = vi.fn(() => Effect.succeed(null));
        const transformFeedImage = vi.fn();
        const runtime = makeRuntime({
            repository: {
                ...makeRuntime().repository,
                findOwnedFeedSource,
            },
            service: {
                ...makeRuntime().service,
                transformFeedImage,
            },
        });

        const response = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
            get,
        );

        expect(response.status).toBe(404);
        expect(findOwnedFeedSource).toHaveBeenCalledWith(7, 21);
        expect(transformFeedImage).not.toHaveBeenCalled();
    });

    it('uses only the authoritative stored source and fixed path preset', async () => {
        const transformFeedImage = vi.fn(
            async () =>
                new Response(new Uint8Array([1, 2, 3]).buffer, {
                    headers: { 'content-type': 'image/webp' },
                }),
        );
        const rateLimit = vi.fn(async () => ({ success: true }));
        const runtime = makeRuntime({
            service: {
                ...makeRuntime().service,
                transformFeedImage,
            },
            rateLimit,
        });

        const response = await makeApp(runtime).request(
            '/api/images/feeds/21/medium',
            get,
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toBe('image/webp');
        expect(response.headers.get('cache-control')).toBe('private, no-store');
        expect(transformFeedImage).toHaveBeenCalledWith({
            sourceUrl: 'https://images.example.test/icon.png',
            preset: 'medium',
            accept: 'image/webp,*/*',
            admitFetch: expect.any(Function),
        });
        // The service did not need a fetch, so no token was spent.
        expect(rateLimit).not.toHaveBeenCalled();
    });

    it('cannot become an open proxy through query or preset input', async () => {
        const transformFeedImage = vi.fn();
        const runtime = makeRuntime({
            service: {
                ...makeRuntime().service,
                transformFeedImage,
            },
        });
        const app = makeApp(runtime);

        for (const path of [
            '/api/images/feeds/21/small?url=https://attacker.example/icon.png',
            '/api/images/feeds/21/128',
            '/api/images/feeds/21/small/https%3A%2F%2Fattacker.example',
        ]) {
            const response = await app.request(path, get);
            expect(response.status).toBe(404);
        }
        expect(transformFeedImage).not.toHaveBeenCalled();
    });

    it('returns an opaque error that activates the client fallback for feed image failures', async () => {
        const cases: ImageRuntime[] = [
            makeRuntime({
                repository: {
                    ...makeRuntime().repository,
                    findOwnedFeedSource: () =>
                        Effect.succeed({ faviconUrl: null }),
                },
            }),
            makeRuntime({
                service: {
                    ...makeRuntime().service,
                    transformFeedImage: async () => {
                        throw new Error('private upstream failure');
                    },
                },
            }),
            makeRuntime({
                service: {
                    ...makeRuntime().service,
                    transformFeedImage: async () =>
                        new Response(new Uint8Array([1]).buffer, {
                            headers: { 'content-type': 'image/svg+xml' },
                        }),
                },
            }),
        ];

        for (const runtime of cases) {
            const response = await makeApp(runtime).request(
                '/api/images/feeds/21/small',
                get,
            );
            expect(response.status).toBe(404);
            expect(response.headers.get('content-type')).toBeNull();
            expect(response.headers.get('cache-control')).toBe(
                'private, no-store',
            );
            expect(response.headers.get('x-content-type-options')).toBe(
                'nosniff',
            );
            expect((await response.arrayBuffer()).byteLength).toBe(0);
        }
    });
});

// A real service without a transform cache, so every request is a cache miss
// that asks the route for fetch admission.
const uncachedService = () => {
    const fetch = vi.fn(
        async () =>
            new Response(new Uint8Array([1, 2, 3]).buffer, {
                headers: { 'content-type': 'image/png' },
            }),
    );
    const transformer: {
        readonly transform: () => unknown;
        readonly output: () => Promise<{ readonly response: () => Response }>;
    } = {
        transform: () => transformer,
        output: async () => ({
            response: () =>
                new Response(new Uint8Array([4, 5, 6]).buffer, {
                    headers: { 'content-type': 'image/webp' },
                }),
        }),
    };
    const service = makeImageService({
        images: { input: () => transformer } as unknown as ImagesBinding,
        fetch: fetch as typeof globalThis.fetch,
    });
    return { service, fetch };
};

describe('feed image rate limiting', () => {
    it('spends a token only when the service must fetch an uncached image', async () => {
        const { service, fetch } = uncachedService();
        const rateLimit = vi.fn(async () => ({ success: false }));
        const runtime = makeRuntime({ service, rateLimit });

        const limited = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
            get,
        );

        expect(limited.status).toBe(429);
        await expect(limited.json()).resolves.toMatchObject({
            error: { code: 'rate_limited' },
        });
        expect(limited.headers.get('cache-control')).toBe('private, no-store');
        expect(rateLimit).toHaveBeenCalledWith('image:7');
        expect(fetch).not.toHaveBeenCalled();

        rateLimit.mockResolvedValue({ success: true });
        const admitted = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
            get,
        );

        expect(admitted.status).toBe(200);
        expect(admitted.headers.get('content-type')).toBe('image/webp');
        expect(rateLimit).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('reports an unavailable rate limiter as a service failure', async () => {
        const { service, fetch } = uncachedService();
        const runtime = makeRuntime({
            service,
            rateLimit: async () => {
                throw new Error('rate limiter unavailable');
            },
        });

        const response = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
            get,
        );

        expect(response.status).toBe(503);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('checks feed ownership before spending a token', async () => {
        const { service } = uncachedService();
        const rateLimit = vi.fn(async () => ({ success: true }));
        const runtime = makeRuntime({
            repository: {
                ...makeRuntime().repository,
                findOwnedFeedSource: () => Effect.succeed(null),
            },
            service,
            rateLimit,
        });

        const response = await makeApp(runtime).request(
            '/api/images/feeds/21/small',
            get,
        );

        expect(response.status).toBe(404);
        expect(rateLimit).not.toHaveBeenCalled();
    });
});

describe('article image routes', () => {
    it('keeps missing and failed article images out of browser caches', async () => {
        const cases: ImageRuntime[] = [
            makeRuntime({
                repository: {
                    ...makeRuntime().repository,
                    findOwnedArticleSource: () => Effect.succeed(null),
                },
            }),
            makeRuntime({
                service: {
                    ...makeRuntime().service,
                    transformArticleImage: async () => {
                        throw new Error('upstream unavailable');
                    },
                },
            }),
        ];

        for (const runtime of cases) {
            const response = await makeApp(runtime).request(
                '/api/images/entries/31/1',
                get,
            );
            expect(response.headers.get('cache-control')).toBe(
                'private, no-store',
            );
        }
    });
});
