import {
    ApiErrorResponse,
    CreateSubscriptionResponse,
    MoveSubscriptionResponse,
    SubscriptionManagementResponse,
} from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import { CsrfInvalid } from '../auth/errors';
import type {
    AuthenticatedSession,
    AuthRuntime,
    AuthService,
} from '../auth/service';
import { RateLimited } from '../errors';
import { Auth } from '../http/route';
import { SubscriptionConflict, SubscriptionFeedError } from './errors';
import { registerSubscriptionRoutes } from './routes';
import { type SubscriptionService, Subscriptions } from './service';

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
    user: {
        id: 7,
        username: 'reader',
        displayName: 'Reader',
        isAdmin: false,
    },
    expiresAt: 2_000_000_000_000,
    csrfTokenHash: new Uint8Array(32),
};
const category = { id: 11, name: 'Tech', subscriptionCount: 1 };
const subscription = {
    feedId: 21,
    categoryId: 11,
    categoryName: 'Tech',
    feedName: 'Feed',
    customFeedName: null,
    feedUrl: 'https://example.test/feed.xml',
    siteUrl: 'https://example.test/',
    faviconUrl: '/api/images/feeds/21/small',
    faviconIsDark: null,
    entryCount: 4,
    unreadCount: 2,
    isGone: false,
    movedToUrl: null,
    consecutiveFailures: 0,
    lastAttemptAt: null,
    lastSuccessfulRefreshAt: null,
    lastFailedRefreshAt: null,
    lastErrorClass: null,
    lastErrorMessage: null,
    filterRules: {
        excludeTitle: [],
        excludeContent: [],
        excludeAuthor: [],
    },
    refreshes: [],
};

const authService = (overrides: Partial<AuthService> = {}): AuthService =>
    ({
        authenticateSession: () => Effect.succeed(session),
        authorizeMutation: () => Effect.void,
        ...overrides,
    }) as AuthService;
const subscriptionService = (
    overrides: Partial<SubscriptionService> = {},
): SubscriptionService =>
    ({
        list: () =>
            Effect.succeed({
                categories: [category],
                subscriptions: [subscription],
            }),
        createSubscription: () =>
            Effect.succeed({
                kind: 'created' as const,
                subscription,
                createdFeed: true,
                createdSubscription: true,
            }),
        createCategory: () => Effect.succeed({ category }),
        updateCategory: () => Effect.succeed({ category }),
        deleteCategory: () => Effect.void,
        updateSubscription: () => Effect.succeed({ subscription }),
        unsubscribe: () => Effect.void,
        limitFeedAdd: () => Effect.void,
        ...overrides,
    }) as SubscriptionService;
const app = (
    service: SubscriptionService = subscriptionService(),
    auth: AuthService = authService(),
) => {
    const hono = new Hono<{ Bindings: Env }>();
    const authRuntime: AuthRuntime = { config, service: auth };
    registerSubscriptionRoutes(hono, {
        services: () =>
            Layer.merge(
                Layer.succeed(Auth, authRuntime),
                Layer.succeed(Subscriptions, service),
            ),
    });
    return hono;
};
const cookie = `${config.sessionCookie.name}=session-secret`;
const csrfCookie = `${config.csrfCookie.name}=csrf-secret`;
const request = (method: string, body?: unknown) => ({
    method,
    headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf-secret',
        Cookie: `${cookie}; ${csrfCookie}`,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const decode = async <S extends Schema.ConstraintDecoder<unknown>>(
    response: Response,
    schema: S,
): Promise<S['Type']> =>
    Schema.decodeUnknownSync(schema)(await response.json());

describe('subscription management routes', () => {
    it('authenticates and schema-encodes the management response', async () => {
        const response = await app().request('/api/subscriptions/manage', {
            headers: { Cookie: cookie },
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        await expect(
            decode(response, SubscriptionManagementResponse),
        ).resolves.toMatchObject({
            categories: [{ id: 11 }],
            subscriptions: [{ feedId: 21 }],
        });
    });

    it('validates, rate-limits, and CSRF-protects feed creation', async () => {
        const createSubscription = vi.fn(() =>
            Effect.succeed({
                kind: 'created' as const,
                subscription,
                createdFeed: true,
                createdSubscription: true,
            }),
        );
        const response = await app(
            subscriptionService({ createSubscription }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'https://example.test/feed.xml',
                categoryId: 11,
            }),
        );

        expect(response.status).toBe(200);
        await expect(
            decode(response, CreateSubscriptionResponse),
        ).resolves.toMatchObject({ createdFeed: true });
        expect(createSubscription).toHaveBeenCalledWith(7, {
            feedUrl: 'https://example.test/feed.xml',
            categoryId: 11,
        });

        const firstFeed = await app(
            subscriptionService({ createSubscription }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'https://example.test/feed.xml',
                categoryName: 'Tech',
            }),
        );
        expect(firstFeed.status).toBe(200);
        expect(createSubscription).toHaveBeenCalledWith(7, {
            feedUrl: 'https://example.test/feed.xml',
            categoryName: 'Tech',
        });

        const invalid = await app().request(
            '/api/subscriptions',
            request('POST', { feedUrl: 'not trimmed ', categoryId: 11 }),
        );
        expect(invalid.status).toBe(400);

        const csrfFailure = await app(
            subscriptionService(),
            authService({
                authorizeMutation: () => Effect.fail(new CsrfInvalid()),
            }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'https://example.test/feed.xml',
                categoryId: 11,
            }),
        );
        expect(csrfFailure.status).toBe(403);
    });

    it('schema-encodes candidate selection without changing route security', async () => {
        const createSubscription = vi.fn(() =>
            Effect.succeed({
                kind: 'selection_required' as const,
                candidates: [
                    {
                        title: 'Example',
                        feedUrl: 'https://example.test/feed.xml',
                        siteUrl: 'https://example.test/',
                        identicalTo: ['https://example.test/news/feed.xml'],
                    },
                    {
                        title: 'Example News',
                        feedUrl: 'https://example.test/news/feed.xml',
                        siteUrl: 'https://example.test/news/',
                        identicalTo: ['https://example.test/feed.xml'],
                    },
                ],
            }),
        );
        const response = await app(
            subscriptionService({ createSubscription }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'https://example.test/news/',
                categoryId: 11,
            }),
        );

        expect(response.status).toBe(200);
        await expect(
            decode(response, CreateSubscriptionResponse),
        ).resolves.toMatchObject({
            kind: 'selection_required',
            candidates: [
                {
                    feedUrl: 'https://example.test/feed.xml',
                    identicalTo: ['https://example.test/news/feed.xml'],
                },
                {
                    feedUrl: 'https://example.test/news/feed.xml',
                    identicalTo: ['https://example.test/feed.xml'],
                },
            ],
        });
        expect(createSubscription).toHaveBeenCalledWith(7, {
            feedUrl: 'https://example.test/news/',
            categoryId: 11,
        });
    });

    it.each([
        [
            'invalid_url',
            400,
            'validation_error',
            'Enter a valid public HTTP(S) feed or website URL',
        ],
        [
            'unresolvable_host',
            400,
            'validation_error',
            'Could not resolve this hostname. Check the URL and try again',
        ],
        [
            'unsupported_feed',
            400,
            'validation_error',
            'No supported feed was found at this URL',
        ],
        [
            'feed_too_large',
            400,
            'validation_error',
            'The feed document is too large',
        ],
        [
            'upstream_rate_limited',
            503,
            'service_unavailable',
            'The feed site is rate limiting requests. Try again later',
        ],
        [
            'temporarily_unavailable',
            503,
            'service_unavailable',
            'Feed discovery is temporarily unavailable',
        ],
    ] as const)(
        'maps %s feed failures to a safe actionable response',
        async (reason, status, code, message) => {
            const response = await app(
                subscriptionService({
                    createSubscription: () =>
                        Effect.fail(new SubscriptionFeedError({ reason })),
                }),
            ).request(
                '/api/subscriptions',
                request('POST', {
                    feedUrl: 'https://example.test/feed.xml',
                    categoryId: 11,
                }),
            );

            expect(response.status).toBe(status);
            await expect(decode(response, ApiErrorResponse)).resolves.toEqual({
                error: { code, message },
            });
        },
    );

    it('returns a typed 413 before decoding oversized JSON', async () => {
        const createSubscription = vi.fn();
        const response = await app(
            subscriptionService({ createSubscription }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'x'.repeat(64 * 1_024),
                categoryId: 11,
            }),
        );

        expect(response.status).toBe(413);
        await expect(decode(response, ApiErrorResponse)).resolves.toEqual({
            error: {
                code: 'payload_too_large',
                message: 'Request body is too large',
            },
        });
        expect(createSubscription).not.toHaveBeenCalled();
    });

    it('returns a clear error for an existing subscription', async () => {
        const response = await app(
            subscriptionService({
                createSubscription: () =>
                    Effect.fail(
                        new SubscriptionConflict({
                            reason: 'already_subscribed',
                        }),
                    ),
            }),
        ).request(
            '/api/subscriptions',
            request('POST', {
                feedUrl: 'https://example.test/feed.xml',
                categoryId: 11,
            }),
        );

        expect(response.status).toBe(409);
        await expect(decode(response, ApiErrorResponse)).resolves.toEqual({
            error: {
                code: 'conflict',
                message: 'You are already subscribed to this feed',
            },
        });
    });

    it('maps category conflicts without exposing storage details', async () => {
        const response = await app(
            subscriptionService({
                deleteCategory: () =>
                    Effect.fail(
                        new SubscriptionConflict({ reason: 'category_in_use' }),
                    ),
            }),
        ).request('/api/categories/11', request('DELETE'));

        expect(response.status).toBe(409);
        await expect(decode(response, ApiErrorResponse)).resolves.toEqual({
            error: {
                code: 'conflict',
                message: 'Move or remove feeds before deleting this category',
            },
        });
    });

    it('reports the supported full-history filter maximum', async () => {
        const response = await app(
            subscriptionService({
                updateSubscription: () =>
                    Effect.fail(
                        new SubscriptionConflict({
                            reason: 'filter_rebuild_too_large',
                        }),
                    ),
            }),
        ).request(
            '/api/subscriptions/21',
            request('PATCH', {
                categoryId: 11,
                customFeedName: null,
                filterRules: {
                    excludeTitle: ['sponsor'],
                    excludeContent: [],
                    excludeAuthor: [],
                },
            }),
        );

        expect(response.status).toBe(409);
        await expect(decode(response, ApiErrorResponse)).resolves.toEqual({
            error: {
                code: 'conflict',
                message:
                    'Filters can be changed for feeds with up to 15,000 existing entries',
            },
        });
    });
    it('moves a subscription and explains a move to the same feed', async () => {
        const calls: unknown[] = [];
        const moved = await app(
            subscriptionService({
                moveSubscription: (userId, feedId, feedUrl) => {
                    calls.push({ userId, feedId, feedUrl });
                    return Effect.succeed({
                        kind: 'moved' as const,
                        subscription,
                        keptOldSubscription: false,
                    });
                },
            }),
        ).request(
            '/api/subscriptions/20/move',
            request('POST', { feedUrl: 'https://example.test/feed.xml' }),
        );
        expect(moved.status).toBe(200);
        await expect(
            decode(moved, MoveSubscriptionResponse),
        ).resolves.toMatchObject({
            kind: 'moved',
            subscription: { feedId: 21 },
            keptOldSubscription: false,
        });
        expect(calls).toEqual([
            {
                userId: session.user.id,
                feedId: 20,
                feedUrl: 'https://example.test/feed.xml',
            },
        ]);

        const same = await app(
            subscriptionService({
                moveSubscription: () =>
                    Effect.fail(
                        new SubscriptionConflict({ reason: 'same_feed' }),
                    ),
            }),
        ).request(
            '/api/subscriptions/21/move',
            request('POST', { feedUrl: 'https://example.test/feed.xml' }),
        );
        expect(same.status).toBe(409);
        await expect(decode(same, ApiErrorResponse)).resolves.toEqual({
            error: {
                code: 'conflict',
                message: 'This URL leads to the feed you already follow',
            },
        });
    });

    it('checks the feed-add limit before creating or moving', async () => {
        const createSubscription = vi.fn(() => Effect.die('not called'));
        const moveSubscription = vi.fn(() => Effect.die('not called'));
        const limited = app(
            subscriptionService({
                createSubscription,
                moveSubscription,
                limitFeedAdd: () => Effect.fail(new RateLimited()),
            } as Partial<SubscriptionService>),
        );

        const created = await limited.request(
            '/api/subscriptions',
            request('POST', { feedUrl: 'https://example.test/feed.xml' }),
        );
        const moved = await limited.request(
            '/api/subscriptions/21/move',
            request('POST', { feedUrl: 'https://example.test/other.xml' }),
        );

        expect(created.status).toBe(429);
        expect(moved.status).toBe(429);
        expect(createSubscription).not.toHaveBeenCalled();
        expect(moveSubscription).not.toHaveBeenCalled();
    });
});
