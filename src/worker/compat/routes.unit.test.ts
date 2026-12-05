import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import { AuthenticationFailed } from '../auth/errors';
import type { AuthService } from '../auth/service';
import { NotFound, RateLimited } from '../errors';
import { Auth } from '../http/route';
import { Reader, type ReaderService } from '../reader/service';
import {
    type SubscriptionService,
    Subscriptions,
} from '../subscriptions/service';
import { Compat, MAX_GOOGLE_CONTENT_ITEMS } from './repository';
import {
    type CompatibilityRouteDependencies,
    registerCompatibilityRoutes,
} from './routes';

const authentication = {
    tokenId: 91,
    user: {
        id: 72,
        username: 'owner',
        displayName: 'Owner',
        isAdmin: false,
    },
    scopes: ['google-reader', 'fever'] as const,
};

const makeHarness = (overrides: {
    readonly service?: Partial<AuthService>;
    readonly compat?: Partial<Compat['Service']>;
    readonly reader?: Partial<ReaderService>;
    readonly subscriptions?: Partial<SubscriptionService>;
    readonly loginRateLimit?: CompatibilityRouteDependencies['loginRateLimit'];
    readonly syncRateLimit?: CompatibilityRouteDependencies['syncRateLimit'];
}) => {
    const authenticateAppToken = vi.fn(() => Effect.succeed(authentication));
    const authenticateAppTokenCredential = vi.fn((input) =>
        input.plaintextToken === 'bad'
            ? Effect.fail(new AuthenticationFailed())
            : Effect.succeed(authentication),
    );
    const authenticateFeverApiKey = vi.fn((apiKey) =>
        apiKey === '00000000000000000000000000000000'
            ? Effect.succeed(authentication)
            : Effect.fail(new AuthenticationFailed()),
    );
    const compat = {
        getProfile: () =>
            Effect.succeed({
                id: 72,
                username: 'owner',
                email: 'owner@example.test',
                displayName: 'Owner',
            }),
        listCategories: () => Effect.succeed([{ id: 7, name: 'News' }]),
        listSubscriptions: () =>
            Effect.succeed([
                {
                    feedId: 8,
                    categoryId: 7,
                    categoryName: 'News',
                    title: 'Feed',
                    feedUrl: 'https://example.test/feed.xml',
                    siteUrl: 'https://example.test',
                    faviconUrl: 'https://upstream.example/private-icon.png',
                    lastSuccessfulRefreshAt: 1_700_000_000_000,
                },
            ]),
        listItemIds: (_userId, filter) =>
            Effect.succeed(filter === 'starred' ? [4_660] : [4_660, 4_661]),
        findEntries: () =>
            Effect.succeed([
                {
                    id: 4_660,
                    feedId: 8,
                    title: 'Item',
                    url: 'https://example.test/item',
                    author: 'Author',
                    publishedAt: 1_700_000_000_123,
                    updatedAt: 1_700_000_001_000,
                    feedName: 'Feed',
                    contentHtml: '<p>Item</p>',
                    read: false,
                    starredAt: null,
                },
            ]),
        listFeverItems: () =>
            Effect.succeed({
                total: 1,
                entries: [
                    {
                        id: 4_660,
                        feedId: 8,
                        title: 'Item',
                        url: 'https://example.test/item',
                        author: 'Author',
                        publishedAt: 1_700_000_000_123,
                        updatedAt: 1_700_000_001_000,
                        feedName: 'Feed',
                        contentHtml: '<p>Item</p>',
                        read: false,
                        starredAt: null,
                    },
                ],
            }),
        ...overrides.compat,
    } as Compat['Service'];
    const reader = {
        setRead: () =>
            Effect.succeed({
                entryId: 4_660,
                feedId: 8,
                read: true,
                readChangedAt: 1,
                starred: false,
                starredAt: null,
                archived: false,
                archivedAt: null,
            }),
        setStarred: () =>
            Effect.succeed({
                entryId: 4_660,
                feedId: 8,
                read: false,
                readChangedAt: null,
                starred: true,
                starredAt: 1,
                archived: false,
                archivedAt: null,
            }),
        setReadMany: (_userId: number, entryIds: readonly number[]) =>
            Effect.succeed(entryIds.length),
        setStarredMany: (_userId: number, entryIds: readonly number[]) =>
            Effect.succeed(entryIds.length),
        ...overrides.reader,
    } as ReaderService;
    const auth = {
        config: {} as AuthConfig,
        service: {
            authenticateAppToken,
            authenticateAppTokenCredential,
            authenticateFeverApiKey,
            ...overrides.service,
        } as AuthService,
    };
    const subscriptions = {
        limitFeedAdd: () => Effect.void,
        ...overrides.subscriptions,
    } as SubscriptionService;
    const services = () =>
        Layer.mergeAll(
            Layer.succeed(Auth, auth),
            Layer.succeed(Compat, compat),
            Layer.succeed(Reader, reader),
            Layer.succeed(Subscriptions, subscriptions),
            Layer.effectDiscard(TestClock.setTime(1_800_000_000_000)).pipe(
                Layer.provideMerge(TestClock.layer()),
            ),
        );
    const rateKeys: string[] = [];
    const loginRateKeys: string[] = [];
    const syncRateKeys: string[] = [];
    const app = registerCompatibilityRoutes(new Hono<{ Bindings: Env }>(), {
        services,
        loginRateLimit: (env, key) => {
            rateKeys.push(key);
            loginRateKeys.push(key);
            return overrides.loginRateLimit?.(env, key) ?? Effect.void;
        },
        syncRateLimit: (env, key) => {
            rateKeys.push(key);
            syncRateKeys.push(key);
            return overrides.syncRateLimit?.(env, key) ?? Effect.void;
        },
    });
    return {
        app,
        authenticateAppToken,
        authenticateAppTokenCredential,
        authenticateFeverApiKey,
        rateKeys,
        loginRateKeys,
        syncRateKeys,
    };
};

const formRequest = (body: URLSearchParams): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
});

describe('compatibility protocol routes', () => {
    it('ClientLogin validates but never creates a Google credential', async () => {
        const harness = makeHarness({});
        const response = await harness.app.request(
            '/api/reader/accounts/ClientLogin',
            formRequest(
                new URLSearchParams({ Email: 'owner', Passwd: 'opaque-token' }),
            ),
            {} as Env,
        );

        expect(response.status).toBe(200);
        expect(await response.text()).toBe(
            'SID=opaque-token\nLSID=opaque-token\nAuth=opaque-token\n',
        );
        expect(harness.authenticateAppToken).toHaveBeenCalledWith({
            username: 'owner',
            plaintextToken: 'opaque-token',
            requiredScope: 'google-reader',
        });
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(harness.rateKeys).toEqual([
            'compat:google:pre-auth:local-development',
        ]);
        expect(harness.loginRateKeys).toEqual(harness.rateKeys);
        expect(harness.syncRateKeys).toEqual([]);
    });

    it('rejects oversized forms with a sanitized protocol response', async () => {
        const harness = makeHarness({});
        const response = await harness.app.request(
            '/api/reader/accounts/ClientLogin',
            {
                method: 'POST',
                headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                },
                body: `Email=owner&Passwd=${'x'.repeat(128 * 1_024)}`,
            },
            {} as Env,
        );

        expect(response.status).toBe(413);
        expect(await response.text()).toBe('Error=BadRequest\n');
        expect(harness.authenticateAppToken).not.toHaveBeenCalled();
    });

    it('rate-limits invalid Google credentials by IP before verification', async () => {
        const harness = makeHarness({
            syncRateLimit: () => Effect.fail(new RateLimited()),
        });
        const response = await harness.app.request(
            '/api/reader/reader/api/0/user-info',
            {
                headers: {
                    Authorization: 'GoogleLogin auth=bad',
                    'CF-Connecting-IP': '203.0.113.20',
                },
            },
            {} as Env,
        );

        expect(response.status).toBe(429);
        expect(await response.text()).toBe('Error=RateLimited\n');
        expect(harness.rateKeys).toEqual([
            'compat:google:pre-auth:203.0.113.20',
        ]);
        expect(harness.authenticateAppTokenCredential).not.toHaveBeenCalled();
        expect(harness.loginRateKeys).toEqual([]);
        expect(harness.syncRateKeys).toEqual(harness.rateKeys);
    });

    it('rate-limits invalid Fever credentials by IP before verification', async () => {
        const harness = makeHarness({
            syncRateLimit: () => Effect.fail(new RateLimited()),
        });
        const response = await harness.app.request(
            '/api/fever/',
            {
                ...formRequest(
                    new URLSearchParams({
                        api_key: 'ffffffffffffffffffffffffffffffff',
                    }),
                ),
                headers: {
                    'CF-Connecting-IP': '203.0.113.21',
                    'content-type': 'application/x-www-form-urlencoded',
                },
            },
            {} as Env,
        );

        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ api_version: 3, auth: 1 });
        expect(harness.rateKeys).toEqual([
            'compat:fever:pre-auth:203.0.113.21',
        ]);
        expect(harness.authenticateFeverApiKey).not.toHaveBeenCalled();
        expect(harness.loginRateKeys).toEqual([]);
        expect(harness.syncRateKeys).toEqual(harness.rateKeys);
    });

    it('routes Reeder bursts around the strict login limiter', async () => {
        const harness = makeHarness({
            loginRateLimit: () => Effect.fail(new RateLimited()),
            syncRateLimit: () => Effect.void,
        });
        const request = () =>
            harness.app.request(
                '/api/reader/reader/api/0/stream/items/contents',
                {
                    ...formRequest(new URLSearchParams({ i: '4660' })),
                    headers: {
                        'content-type': 'application/x-www-form-urlencoded',
                        Authorization: 'GoogleLogin auth=opaque-token',
                    },
                },
                {} as Env,
            );

        const responses = await Promise.all(
            Array.from({ length: 25 }, () => request()),
        );

        expect(responses.map(({ status }) => status)).toEqual(
            Array.from({ length: 25 }, () => 200),
        );
        expect(harness.loginRateKeys).toEqual([]);
        expect(harness.syncRateKeys).toHaveLength(50);
    });

    it.each([
        {
            name: 'user info',
            path: '/api/reader/reader/api/0/user-info',
            body: undefined,
        },
        {
            name: 'token',
            path: '/api/reader/reader/api/0/token',
            body: undefined,
        },
        {
            name: 'subscription list',
            path: '/api/reader/reader/api/0/subscription/list',
            body: undefined,
        },
        {
            name: 'tag list',
            path: '/api/reader/reader/api/0/tag/list?output=json',
            body: undefined,
        },
        {
            name: 'item IDs',
            path: '/api/reader/reader/api/0/stream/items/ids',
            body: undefined,
        },
        {
            name: 'item contents',
            path: '/api/reader/reader/api/0/stream/items/contents',
            body: new URLSearchParams({ i: '4660' }),
        },
        {
            name: 'tag edits',
            path: '/api/reader/reader/api/0/edit-tag',
            body: new URLSearchParams({
                i: '4660',
                a: 'user/-/state/com.google/read',
            }),
        },
    ])(
        'applies IP then token limits to protected Google $name',
        async ({ path, body }) => {
            const harness = makeHarness({});
            const response = await harness.app.request(
                path,
                {
                    ...(body === undefined ? {} : { method: 'POST', body }),
                    headers: {
                        Authorization: 'GoogleLogin auth=opaque-token',
                        'CF-Connecting-IP': '203.0.113.22',
                        ...(body === undefined
                            ? {}
                            : {
                                  'content-type':
                                      'application/x-www-form-urlencoded',
                              }),
                    },
                },
                {} as Env,
            );

            expect(response.status).toBe(200);
            expect(harness.rateKeys).toEqual([
                'compat:google:pre-auth:203.0.113.22',
                'compat:google:token:91',
            ]);
            expect(harness.loginRateKeys).toEqual([]);
            expect(harness.syncRateKeys).toEqual(harness.rateKeys);
            expect(harness.authenticateAppTokenCredential).toHaveBeenCalledWith(
                {
                    plaintextToken: 'opaque-token',
                    requiredScope: 'google-reader',
                },
            );
        },
    );

    it('passes Google item-ID time bounds to the repository', async () => {
        const listItemIds = vi.fn(() => Effect.succeed([4_661, 4_660]));
        const harness = makeHarness({ compat: { listItemIds } });
        const response = await harness.app.request(
            '/api/reader/reader/api/0/stream/items/ids?xt=user/-/state/com.google/read&n=20&ot=1700000000&nt=1700000100',
            { headers: { Authorization: 'GoogleLogin auth=opaque-token' } },
            {} as Env,
        );

        expect(response.status).toBe(200);
        expect(listItemIds).toHaveBeenCalledWith(72, 'unread', 20, {
            createdFrom: 1_700_000_000_000,
            createdBefore: 1_700_000_101_000,
        });

        const invalid = await harness.app.request(
            '/api/reader/reader/api/0/stream/items/ids?ot=yesterday',
            { headers: { Authorization: 'GoogleLogin auth=opaque-token' } },
            {} as Env,
        );
        expect(invalid.status).toBe(400);
    });

    it('keeps Google subscription favicon URLs empty', async () => {
        const harness = makeHarness({});
        const response = await harness.app.request(
            '/api/reader/reader/api/0/subscription/list',
            {
                headers: {
                    Authorization: 'GoogleLogin auth=opaque-token',
                },
            },
            {} as Env,
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            subscriptions: [{ id: 'feed/8', iconUrl: '' }],
        });
    });

    it('lists Google tags whose label IDs match subscription categories', async () => {
        const harness = makeHarness({});
        const request = (path: string) =>
            harness.app.request(
                path,
                {
                    headers: {
                        Authorization: 'GoogleLogin auth=opaque-token',
                    },
                },
                {} as Env,
            );

        const response = await request(
            '/api/reader/reader/api/0/tag/list?output=json',
        );
        const subscriptions = await request(
            '/api/reader/reader/api/0/subscription/list?output=json',
        );

        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(response.headers.get('content-type')).toBe(
            'application/json; charset=UTF-8',
        );
        expect(await response.json()).toEqual({
            tags: [
                { id: 'user/72/state/com.google/starred' },
                { id: 'user/72/label/News', label: 'News', type: 'folder' },
            ],
        });
        expect(await subscriptions.json()).toMatchObject({
            subscriptions: [
                { categories: [{ id: 'user/72/label/News', label: 'News' }] },
            ],
        });

        const denied = await harness.app.request(
            '/api/reader/reader/api/0/tag/list',
            { headers: { Authorization: 'GoogleLogin auth=bad' } },
            {} as Env,
        );
        expect(denied.status).toBe(403);
        expect(await denied.text()).toBe('Error=InvalidAuthToken\n');
    });

    it('accepts NetNewsWire content batches up to the item cap', async () => {
        const findEntries = vi.fn(() => Effect.succeed([]));
        const harness = makeHarness({ compat: { findEntries } });
        const request = (count: number) => {
            const body = new URLSearchParams({
                T: 'opaque-token',
                output: 'json',
            });
            for (let id = 1; id <= count; id += 1) {
                body.append('i', String(id));
            }
            return harness.app.request(
                '/api/reader/reader/api/0/stream/items/contents',
                {
                    ...formRequest(body),
                    headers: {
                        'content-type': 'application/x-www-form-urlencoded',
                        Authorization: 'GoogleLogin auth=opaque-token',
                    },
                },
                {} as Env,
            );
        };

        expect((await request(MAX_GOOGLE_CONTENT_ITEMS)).status).toBe(200);
        expect(findEntries).toHaveBeenCalledTimes(1);
        const rejected = await request(MAX_GOOGLE_CONTENT_ITEMS + 1);
        expect(rejected.status).toBe(400);
        expect(findEntries).toHaveBeenCalledTimes(1);
    });

    it('serves Google JSON content and text authentication errors', async () => {
        const harness = makeHarness({});
        const response = await harness.app.request(
            '/api/reader/reader/api/0/stream/items/contents',
            {
                ...formRequest(new URLSearchParams({ i: '4660' })),
                headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                    Authorization: 'GoogleLogin auth=opaque-token',
                },
            },
            {} as Env,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            id: 'user/72/state/com.google/reading-list',
            items: [
                {
                    id: 'tag:google.com,2005:reader/item/0000000000001234',
                    categories: ['user/72/state/com.google/reading-list'],
                    content: { content: '<p>Item</p>' },
                    summary: { content: '<p>Item</p>' },
                },
            ],
            updated: 1_800_000_000,
        });

        const denied = await harness.app.request(
            '/api/reader/reader/api/0/user-info',
            { headers: { Authorization: 'GoogleLogin auth=bad' } },
            {} as Env,
        );
        expect(denied.status).toBe(403);
        expect(await denied.text()).toBe('Error=InvalidAuthToken\n');
    });

    it('keeps Fever GET probes unauthenticated and rejects URL credentials', async () => {
        const harness = makeHarness({});
        const key = '00000000000000000000000000000000';

        for (const [path, request] of [
            ['/api/fever/?api', undefined],
            [`/api/fever/?api_key=${key}`, undefined],
            [
                `/api/fever/?api_key=${key}`,
                formRequest(new URLSearchParams({ api_key: key })),
            ],
        ] as const) {
            const response = await harness.app.request(
                path,
                request,
                {} as Env,
            );
            expect(response.status).toBe(200);
            expect(await response.json()).toEqual({ api_version: 3, auth: 0 });
        }

        expect(harness.authenticateFeverApiKey).not.toHaveBeenCalled();
    });

    it('edit-tag applies every add and remove tag to every item', async () => {
        const setReadMany = vi.fn((_userId: number, ids: readonly number[]) =>
            Effect.succeed(ids.length),
        );
        const setStarredMany = vi.fn(
            (_userId: number, ids: readonly number[]) =>
                Effect.succeed(ids.length),
        );
        const harness = makeHarness({
            reader: { setReadMany, setStarredMany },
        });
        const edit = (body: URLSearchParams) =>
            harness.app.request(
                '/api/reader/reader/api/0/edit-tag',
                {
                    ...formRequest(body),
                    headers: {
                        Authorization: 'GoogleLogin auth=opaque-token',
                        'content-type': 'application/x-www-form-urlencoded',
                    },
                },
                {} as Env,
            );
        const body = new URLSearchParams([
            ['i', 'tag:google.com,2005:reader/item/0000000000001234'],
            ['i', '4661'],
            ['a', 'user/-/state/com.google/read'],
            ['r', 'user/-/state/com.google/starred'],
        ]);

        const response = await edit(body);

        expect(response.status).toBe(200);
        expect(setReadMany).toHaveBeenCalledExactlyOnceWith(
            72,
            [4_660, 4_661],
            true,
        );
        expect(setStarredMany).toHaveBeenCalledExactlyOnceWith(
            72,
            [4_660, 4_661],
            false,
        );

        const tooMany = new URLSearchParams(
            Array.from({ length: 1_001 }, (_, index) => [
                'i',
                String(index + 1),
            ]),
        );
        tooMany.append('a', 'user/-/state/com.google/read');
        expect((await edit(tooMany)).status).toBe(400);
        const invalid = new URLSearchParams([
            ['i', '4660'],
            ['i', 'not-an-item'],
            ['a', 'user/-/state/com.google/read'],
        ]);
        expect((await edit(invalid)).status).toBe(400);
        expect(setReadMany).toHaveBeenCalledOnce();
    });

    it('supports Fever v3 shapes, cursor conventions, and sparse marks', async () => {
        const setStarred = vi.fn(() =>
            Effect.succeed({
                entryId: 4_660,
                feedId: 8,
                read: false,
                readChangedAt: null,
                starred: true,
                starredAt: 1,
                archived: false,
                archivedAt: null,
            }),
        );
        const listFeverItems = vi.fn(() =>
            Effect.succeed({ total: 1, entries: [] }),
        );
        const harness = makeHarness({
            reader: { setStarred },
            compat: { listFeverItems },
        });
        const key = '00000000000000000000000000000000';
        const response = await harness.app.request(
            '/api/fever/?groups&feeds&items&since_id=10&unread_item_ids&saved_item_ids',
            formRequest(
                new URLSearchParams({
                    api_key: key,
                    mark: 'item',
                    id: '4660',
                    as: 'saved',
                }),
            ),
            {} as Env,
        );
        const body = await response.json<Record<string, unknown>>();

        expect(response.status).toBe(200);
        expect(body).toMatchObject({
            api_version: 3,
            auth: 1,
            groups: [{ id: 7, title: 'News' }],
            feeds: [{ id: 8, title: 'Feed', is_spark: 0 }],
            feeds_groups: [{ group_id: 7, feed_ids: '8' }],
            items: [],
            total_items: 1,
            unread_item_ids: '4660,4661',
            saved_item_ids: '4660',
        });
        expect(listFeverItems).toHaveBeenCalledWith(72, { sinceId: 10 });
        expect(setStarred).toHaveBeenCalledWith(72, 4_660, true);
        expect(harness.rateKeys).toEqual([
            'compat:fever:pre-auth:local-development',
            'compat:fever:token:91',
        ]);

        const denied = await harness.app.request(
            '/api/fever/',
            formRequest(
                new URLSearchParams({
                    api_key: 'ffffffffffffffffffffffffffffffff',
                }),
            ),
            {} as Env,
        );
        expect(await denied.json()).toEqual({ api_version: 3, auth: 0 });
    });
});

// The Workerd D1 test covers subscription writes end to end. These cases
// need a failure injected between steps, which a real database cannot
// produce on demand.
describe('Google Reader subscription writes', () => {
    const googleForm = (
        path: string,
        body: Record<string, string>,
    ): [string, RequestInit, Env] => [
        `/api/reader/reader/api/0/subscription/${path}`,
        {
            method: 'POST',
            headers: {
                Authorization: 'GoogleLogin auth=opaque-token',
                'content-type': 'application/x-www-form-urlencoded',
            },
            body: new URLSearchParams(body),
        },
        {} as Env,
    ];

    it('unsubscribe answers OK when a concurrent request removed the feed first', async () => {
        // The lookup still sees the subscription, but the delete finds nothing.
        const { app } = makeHarness({
            subscriptions: {
                findSubscribedFeed: () =>
                    Effect.succeed({
                        feedId: 8,
                        categoryId: 7,
                        categoryName: 'News',
                        feedName: 'Feed',
                        customFeedName: null,
                    }),
                unsubscribe: () => Effect.fail(new NotFound()),
            },
        });
        const response = await app.request(
            ...googleForm('edit', { ac: 'unsubscribe', s: 'feed/8' }),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('OK');
    });

    it('applies the shared feed-add rate limit before subscribing', async () => {
        const subscribeFirstCandidate = vi.fn();
        const { app } = makeHarness({
            subscriptions: {
                subscribeFirstCandidate,
                limitFeedAdd: () => Effect.fail(new RateLimited()),
            },
        });
        const response = await app.request(
            ...googleForm('quickadd', {
                quickadd: 'https://news.example/atom.xml',
            }),
        );
        expect(response.status).toBe(429);
        expect(subscribeFirstCandidate).not.toHaveBeenCalled();
    });
});

const GOOGLE_API = '/api/reader/reader/api/0';
const googleAuthorization = { Authorization: 'GoogleLogin auth=opaque-token' };
// `ot` and `nt` are seconds that must still fit in milliseconds.
const MAX_SECONDS = Math.floor(Number.MAX_SAFE_INTEGER / 1_000);

const googleGet = (app: Hono<{ Bindings: Env }>, path: string) =>
    app.request(
        `${GOOGLE_API}/${path}`,
        { headers: googleAuthorization },
        {} as Env,
    );

const googlePost = (
    app: Hono<{ Bindings: Env }>,
    path: string,
    body: BodyInit,
) =>
    app.request(
        `${GOOGLE_API}/${path}`,
        {
            method: 'POST',
            headers: {
                ...googleAuthorization,
                'content-type': 'application/x-www-form-urlencoded',
            },
            body,
        },
        {} as Env,
    );

const subscriptionStubs = (stubs: Record<string, unknown>) =>
    stubs as Partial<SubscriptionService>;

describe('Google Reader ClientLogin parameters', () => {
    const login = (
        body: BodyInit,
        options: {
            readonly query?: string;
            readonly contentType?: string;
        } = {},
    ) => {
        const harness = makeHarness({});
        const response = harness.app.request(
            `/api/reader/accounts/ClientLogin${options.query ?? ''}`,
            {
                method: 'POST',
                headers:
                    options.contentType === undefined
                        ? {}
                        : { 'content-type': options.contentType },
                body,
            },
            {} as Env,
        );
        return { harness, response };
    };

    it.each([
        { name: 'no fields', body: '' },
        { name: 'no password', body: 'Email=owner' },
        { name: 'an empty email', body: 'Email=&Passwd=token' },
        { name: 'an empty password', body: 'Email=owner&Passwd=' },
        {
            name: 'a 101-character email',
            body: `Email=${'o'.repeat(101)}&Passwd=token`,
        },
        {
            name: 'a 2,049-character password',
            body: `Email=owner&Passwd=${'t'.repeat(2_049)}`,
        },
    ])('rejects $name', async ({ body }) => {
        const { harness, response } = login(body, {
            contentType: 'application/x-www-form-urlencoded',
        });
        const rejected = await response;
        expect(rejected.status).toBe(400);
        expect(await rejected.text()).toBe('Error=BadRequest\n');
        expect(harness.authenticateAppToken).not.toHaveBeenCalled();
    });

    it.each([
        {
            name: 'the longest email and password',
            body: `Email=${'o'.repeat(100)}&Passwd=${'t'.repeat(2_048)}`,
            query: '',
            contentType: 'application/x-www-form-urlencoded',
            username: 'o'.repeat(100),
            token: 't'.repeat(2_048),
        },
        {
            name: 'extra client fields and a charset',
            body: 'accountType=GOOGLE&service=reader&Email=owner&Passwd=token',
            query: '',
            contentType: 'Application/X-WWW-Form-Urlencoded; charset=UTF-8',
            username: 'owner',
            token: 'token',
        },
        {
            name: 'a body without a content type',
            body:
                // A string body would get a text/plain content type.
                new TextEncoder().encode('Email=owner&Passwd=token'),
            query: '',
            contentType: undefined,
            username: 'owner',
            token: 'token',
        },
        {
            name: 'repeated fields, keeping the first',
            body: 'Email=owner&Email=other&Passwd=token&Passwd=other',
            query: '',
            contentType: 'application/x-www-form-urlencoded',
            username: 'owner',
            token: 'token',
        },
        {
            name: 'query-string fields ahead of the form',
            body: 'Email=other&Passwd=other',
            query: '?Email=owner&Passwd=token',
            contentType: 'application/x-www-form-urlencoded',
            username: 'owner',
            token: 'token',
        },
    ])(
        'accepts $name',
        async ({ body, query, contentType, username, token }) => {
            const { harness, response } = login(body, { query, contentType });
            expect((await response).status).toBe(200);
            expect(harness.authenticateAppToken).toHaveBeenCalledWith({
                username,
                plaintextToken: token,
                requiredScope: 'google-reader',
            });
        },
    );

    it.each([
        {
            name: 'a text body',
            body: 'Email=owner&Passwd=token',
            query: '',
            contentType: 'text/plain;charset=UTF-8',
        },
        {
            name: 'a JSON body',
            body: '{"Email":"owner","Passwd":"token"}',
            query: '',
            contentType: 'application/json',
        },
        {
            name: 'a body that is not UTF-8',
            body: new Uint8Array([0x45, 0x6d, 0x61, 0x69, 0x6c, 0x3d, 0xff]),
            query: '',
            contentType: 'application/x-www-form-urlencoded',
        },
        {
            name: 'a URL over 16 KiB',
            body: 'Email=owner&Passwd=token',
            query: `?padding=${'p'.repeat(16 * 1_024)}`,
            contentType: 'application/x-www-form-urlencoded',
        },
    ])('rejects $name', async ({ body, query, contentType }) => {
        const { harness, response } = login(body, { query, contentType });
        expect((await response).status).toBe(400);
        expect(harness.authenticateAppToken).not.toHaveBeenCalled();
    });
});

describe('Google Reader subscription parameters', () => {
    type FoundSubscription = {
        readonly feedId: number;
        readonly categoryId: number;
        readonly categoryName: string;
        readonly feedName: string;
        readonly customFeedName: string | null;
    };
    const subscription: FoundSubscription = {
        feedId: 8,
        categoryId: 7,
        categoryName: 'News',
        feedName: 'Feed',
        customFeedName: null,
    };
    const harnessWithSubscriptions = () => {
        const findSubscribedFeed = vi.fn(
            (..._args: unknown[]): Effect.Effect<FoundSubscription | null> =>
                Effect.succeed(subscription),
        );
        const editSubscription = vi.fn((..._args: unknown[]) => Effect.void);
        const subscribeFirstCandidate = vi.fn((..._args: unknown[]) =>
            Effect.succeed({ feedId: 9 }),
        );
        const harness = makeHarness({
            subscriptions: subscriptionStubs({
                findSubscribedFeed,
                editSubscription,
                subscribeFirstCandidate,
            }),
        });
        return {
            ...harness,
            findSubscribedFeed,
            editSubscription,
            subscribeFirstCandidate,
        };
    };

    it('quickadd strips a stream prefix and keeps the query', async () => {
        const harness = harnessWithSubscriptions();
        harness.findSubscribedFeed.mockReturnValue(
            Effect.succeed({ ...subscription, customFeedName: 'Custom' }),
        );
        const response = await googlePost(
            harness.app,
            'subscription/quickadd',
            new URLSearchParams({ quickadd: 'feed/https://example.test/a' }),
        );

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            numResults: 1,
            query: 'feed/https://example.test/a',
            streamId: 'feed/9',
            streamName: 'Custom',
        });
        expect(harness.subscribeFirstCandidate).toHaveBeenCalledWith(72, {
            feedUrl: 'https://example.test/a',
            categoryName: 'Uncategorized',
        });
        expect(harness.findSubscribedFeed).toHaveBeenCalledWith(72, {
            feedId: 9,
        });
    });

    it('quickadd reads the query string and bounds the URL length', async () => {
        const harness = harnessWithSubscriptions();
        const longest = `https://example.test/${'a'.repeat(2_048 - 21)}`;
        const quickadd = (query: string) =>
            googlePost(
                harness.app,
                `subscription/quickadd?${new URLSearchParams({ quickadd: query })}`,
                '',
            );

        expect((await quickadd(longest)).status).toBe(200);
        expect(harness.subscribeFirstCandidate).toHaveBeenLastCalledWith(72, {
            feedUrl: longest,
            categoryName: 'Uncategorized',
        });
        expect((await quickadd(`${longest}a`)).status).toBe(400);
        expect((await quickadd('')).status).toBe(400);
        expect(harness.subscribeFirstCandidate).toHaveBeenCalledOnce();
    });

    it.each([
        { s: 'feed/8', target: { feedId: 8 } },
        { s: 'feed/007', target: { feedId: 7 } },
        { s: 'feed/ 8 ', target: { feedId: 8 } },
        {
            s: 'feed/ https://example.test/feed.xml ',
            target: { feedUrl: 'https://example.test/feed.xml' },
        },
        {
            s: `feed/${'h'.repeat(2_048)}`,
            target: { feedUrl: 'h'.repeat(2_048) },
        },
        // A signed number is not a feed ID, so it is read as a URL.
        { s: 'feed/-1', target: { feedUrl: '-1' } },
    ])('edit finds the feed for s=$s', async ({ s, target }) => {
        const harness = harnessWithSubscriptions();
        const response = await googlePost(
            harness.app,
            'subscription/edit',
            new URLSearchParams({ ac: 'edit', s }),
        );
        expect(response.status).toBe(200);
        expect(harness.findSubscribedFeed).toHaveBeenCalledWith(72, target);
        expect(harness.editSubscription).toHaveBeenCalledWith(72, 8, {});
    });

    it.each<{
        readonly name: string;
        readonly body: Record<string, string>;
        readonly followed?: boolean;
    }>([
        { name: 'no stream', body: { ac: 'edit' } },
        { name: 'a bare URL', body: { ac: 'edit', s: 'https://x.test/' } },
        { name: 'an empty stream', body: { ac: 'edit', s: 'feed/' } },
        { name: 'a blank stream', body: { ac: 'edit', s: 'feed/   ' } },
        { name: 'feed ID zero', body: { ac: 'edit', s: 'feed/0' } },
        {
            name: 'a feed ID past the safe range',
            body: { ac: 'edit', s: 'feed/9007199254740992' },
        },
        {
            name: 'a 2,049-character stream',
            body: { ac: 'edit', s: `feed/${'h'.repeat(2_049)}` },
        },
        { name: 'no action', body: { s: 'feed/8' } },
        { name: 'an unknown action', body: { ac: 'Edit', s: 'feed/8' } },
        {
            name: 'a 256-character title',
            body: { ac: 'edit', s: 'feed/8', t: 'x'.repeat(256) },
        },
        {
            name: 'an empty label',
            body: { ac: 'edit', s: 'feed/8', a: 'user/-/label/  ' },
        },
        {
            name: 'a 256-character label',
            body: {
                ac: 'edit',
                s: 'feed/8',
                r: `user/7/label/${'x'.repeat(256)}`,
            },
        },
        {
            name: 'a feed ID to subscribe to that is not followed',
            body: { ac: 'subscribe', s: 'feed/8' },
            followed: false,
        },
    ])('edit rejects $name', async ({ body, followed = true }) => {
        const harness = harnessWithSubscriptions();
        if (!followed) {
            harness.findSubscribedFeed.mockReturnValue(Effect.succeed(null));
        }
        const response = await googlePost(
            harness.app,
            'subscription/edit',
            new URLSearchParams(body),
        );
        expect(response.status).toBe(400);
        expect(await response.text()).toBe('Error=BadRequest\n');
        expect(harness.editSubscription).not.toHaveBeenCalled();
        expect(harness.subscribeFirstCandidate).not.toHaveBeenCalled();
    });

    it.each<{
        readonly name: string;
        readonly fields: Record<string, string>;
        readonly edit: object;
    }>([
        {
            name: 'a trimmed title',
            fields: { t: '  Blog  ' },
            edit: { customFeedName: 'Blog' },
        },
        {
            name: 'a blank title',
            fields: { t: '   ' },
            edit: { customFeedName: null },
        },
        {
            name: 'a 255-character title with spaces around it',
            fields: { t: ` ${'x'.repeat(255)} ` },
            edit: { customFeedName: 'x'.repeat(255) },
        },
        {
            name: 'a label of another user ID form',
            fields: { a: 'user/72/label/ Reading ' },
            edit: { categoryName: 'Reading' },
        },
        {
            name: 'a 255-character label',
            fields: { a: `user/-/label/${'x'.repeat(255)}` },
            edit: { categoryName: 'x'.repeat(255) },
        },
        {
            name: 'state tags, which are not labels',
            fields: { a: 'user/-/state/com.google/starred' },
            edit: {},
        },
        {
            name: 'a label with a user name instead of an ID',
            fields: { a: 'user/owner/label/Reading' },
            edit: {},
        },
        {
            name: 'a label with a line break',
            fields: { a: 'user/-/label/Two\nLines' },
            edit: {},
        },
        {
            name: 'removing the current label, in any case',
            fields: { r: 'user/-/label/NEWS' },
            edit: { categoryName: 'Uncategorized' },
        },
        {
            name: 'removing another label',
            fields: { r: 'user/-/label/Sports' },
            edit: {},
        },
        {
            name: 'an added label ahead of a removed one',
            fields: { r: 'user/-/label/News', a: 'user/-/label/Reading' },
            edit: { categoryName: 'Reading' },
        },
    ])('edit applies $name', async ({ fields, edit }) => {
        const harness = harnessWithSubscriptions();
        const response = await googlePost(
            harness.app,
            'subscription/edit',
            new URLSearchParams({
                ac: 'edit',
                s: 'feed/8',
                ...fields,
            }),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('OK');
        expect(harness.editSubscription).toHaveBeenCalledExactlyOnceWith(
            72,
            8,
            edit,
        );
    });

    it('edit keeps the first of repeated fields, query string first', async () => {
        const harness = harnessWithSubscriptions();
        const response = await googlePost(
            harness.app,
            `subscription/edit?s=feed/8&t=Query`,
            new URLSearchParams([
                ['ac', 'edit'],
                ['s', 'feed/9'],
                ['t', 'Form'],
                ['a', 'user/-/label/First'],
                ['a', 'user/-/label/Second'],
            ]),
        );
        expect(response.status).toBe(200);
        expect(harness.findSubscribedFeed).toHaveBeenCalledWith(72, {
            feedId: 8,
        });
        expect(harness.editSubscription).toHaveBeenCalledWith(72, 8, {
            categoryName: 'First',
            customFeedName: 'Query',
        });
    });

    it('subscribe files a new feed URL under its label', async () => {
        const harness = harnessWithSubscriptions();
        harness.findSubscribedFeed.mockReturnValue(Effect.succeed(null));
        const response = await googlePost(
            harness.app,
            'subscription/edit',
            new URLSearchParams({
                ac: 'subscribe',
                s: 'feed/https://example.test/feed.xml',
                a: 'user/-/label/Reading',
                t: 'Title',
            }),
        );
        expect(response.status).toBe(200);
        expect(harness.subscribeFirstCandidate).toHaveBeenCalledWith(72, {
            feedUrl: 'https://example.test/feed.xml',
            categoryName: 'Reading',
        });
        expect(harness.editSubscription).toHaveBeenCalledWith(72, 9, {
            categoryName: 'Reading',
            customFeedName: 'Title',
        });
    });
});

describe('Google Reader stream parameters', () => {
    it.each([
        { query: '', args: ['all', 10_000, {}] },
        { query: 'n=010', args: ['all', 10, {}] },
        { query: 'n=10000', args: ['all', 10_000, {}] },
        { query: 'n=5&n=abc', args: ['all', 5, {}] },
        {
            query: 's=user/-/state/com.google/starred&xt=user/-/state/com.google/read',
            args: ['starred', 10_000, {}],
        },
        {
            query: 's=user/72/state/com.google/starred',
            args: ['all', 10_000, {}],
        },
        {
            query: 's=user/-/state/com.google/reading-list&xt=user/-/state/com.google/read',
            args: ['unread', 10_000, {}],
        },
        {
            query: 'xt=user/72/state/com.google/read',
            args: ['all', 10_000, {}],
        },
        {
            query: 'ot=0&nt=0',
            args: ['all', 10_000, { createdFrom: 0, createdBefore: 1_000 }],
        },
        {
            query: `ot=${MAX_SECONDS - 1}&nt=${MAX_SECONDS - 1}`,
            args: [
                'all',
                10_000,
                {
                    createdFrom: (MAX_SECONDS - 1) * 1_000,
                    createdBefore: MAX_SECONDS * 1_000,
                },
            ],
        },
        // Continuation, order, and output are accepted and ignored.
        { query: 'output=json&r=o&c=abc&ck=1', args: ['all', 10_000, {}] },
    ])('item IDs accept ?$query', async ({ query, args }) => {
        const listItemIds = vi.fn(() => Effect.succeed([4_661, 4_660]));
        const harness = makeHarness({ compat: { listItemIds } });
        const response = await googleGet(
            harness.app,
            `stream/items/ids?${query}`,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            itemRefs: [{ id: '4661' }, { id: '4660' }],
        });
        expect(listItemIds).toHaveBeenCalledWith(72, ...args);
    });

    it.each([
        'n=0',
        'n=',
        'n=10001',
        'n=-1',
        'n=1e3',
        'n=%2B5',
        'n=5.0',
        'n=abc&n=5',
        'ot=-1',
        'ot=1.5',
        'ot=',
        `ot=${MAX_SECONDS}`,
        `nt=${MAX_SECONDS}`,
    ])('item IDs reject ?%s', async (query) => {
        const listItemIds = vi.fn(() => Effect.succeed([]));
        const harness = makeHarness({ compat: { listItemIds } });
        const response = await googleGet(
            harness.app,
            `stream/items/ids?${query}`,
        );
        expect(response.status).toBe(400);
        expect(listItemIds).not.toHaveBeenCalled();
    });

    it('item contents skip IDs they cannot read, query string first', async () => {
        const findEntries = vi.fn(() => Effect.succeed([]));
        const harness = makeHarness({ compat: { findEntries } });
        const response = await googlePost(
            harness.app,
            'stream/items/contents?i=1',
            new URLSearchParams([
                ['i', '4660'],
                ['i', 'tag:google.com,2005:reader/item/0000000000001235'],
                ['i', 'not-an-item'],
                ['i', '0'],
                ['i', '0x10'],
            ]),
        );
        expect(response.status).toBe(200);
        expect(findEntries).toHaveBeenCalledWith(72, [1, 4_660, 4_661, 16]);

        const empty = await googlePost(
            harness.app,
            'stream/items/contents',
            new URLSearchParams({ output: 'json' }),
        );
        expect(empty.status).toBe(200);
        expect(findEntries).toHaveBeenLastCalledWith(72, []);
    });
});

describe('Google Reader edit-tag parameters', () => {
    const harnessWithReader = () => {
        const calls: string[] = [];
        const setReadMany = vi.fn(
            (_userId: number, ids: readonly number[], read: boolean) => {
                calls.push(`read:${ids.join(',')}:${read}`);
                return Effect.succeed(ids.length);
            },
        );
        const setStarredMany = vi.fn(
            (_userId: number, ids: readonly number[], starred: boolean) => {
                calls.push(`starred:${ids.join(',')}:${starred}`);
                return Effect.succeed(ids.length);
            },
        );
        return {
            calls,
            ...makeHarness({ reader: { setReadMany, setStarredMany } }),
        };
    };

    it('applies adds before removes, in request order', async () => {
        const harness = harnessWithReader();
        const response = await googlePost(
            harness.app,
            'edit-tag?i=1',
            new URLSearchParams([
                ['i', '2'],
                ['r', 'user/-/state/com.google/read'],
                ['a', 'user/-/state/com.google/starred'],
                ['a', 'user/-/state/com.google/read'],
            ]),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('OK');
        expect(harness.calls).toEqual([
            'starred:1,2:true',
            'read:1,2:true',
            'read:1,2:false',
        ]);
    });

    it('ignores tags other than read and starred', async () => {
        const harness = harnessWithReader();
        const response = await googlePost(
            harness.app,
            'edit-tag',
            new URLSearchParams([
                ['i', '1'],
                ['a', 'user/-/label/Reading'],
                ['a', 'user/-/state/com.google/kept-unread'],
                ['r', 'user/-/state/com.google/broadcast'],
            ]),
        );
        expect(response.status).toBe(200);
        expect(await response.text()).toBe('OK');
        expect(harness.calls).toEqual([]);
    });

    it('needs from one to 1,000 items', async () => {
        const harness = harnessWithReader();
        const items = (count: number) =>
            new URLSearchParams([
                ...Array.from({ length: count }, (_, index) => [
                    'i',
                    String(index + 1),
                ]),
                ['a', 'user/-/state/com.google/read'],
            ]);
        expect(
            (await googlePost(harness.app, 'edit-tag', items(0))).status,
        ).toBe(400);
        expect(harness.calls).toEqual([]);
        expect(
            (await googlePost(harness.app, 'edit-tag', items(1_000))).status,
        ).toBe(200);
        expect(harness.calls).toHaveLength(1);
    });
});

describe('Fever parameters', () => {
    const key = '00000000000000000000000000000000';
    const fever = (
        app: Hono<{ Bindings: Env }>,
        query: string,
        fields: Record<string, string> = {},
    ) =>
        app.request(
            `/api/fever/?${query}`,
            formRequest(new URLSearchParams({ api_key: key, ...fields })),
            {} as Env,
        );

    it.each([
        { query: 'items', cursor: {} },
        { query: 'items&since_id=0', cursor: { sinceId: 0 } },
        { query: 'items&since_id=007', cursor: { sinceId: 7 } },
        { query: 'items&max_id=0', cursor: {} },
        { query: 'items&max_id=12', cursor: { maxId: 12 } },
        { query: 'items&since_id=5&max_id=0', cursor: { sinceId: 5 } },
        {
            query: 'items&since_id=9007199254740991',
            cursor: { sinceId: 9_007_199_254_740_991 },
        },
        { query: 'items&since_id=5&since_id=abc', cursor: { sinceId: 5 } },
    ])('items accept ?$query', async ({ query, cursor }) => {
        const listFeverItems = vi.fn(() =>
            Effect.succeed({ total: 0, entries: [] }),
        );
        const harness = makeHarness({ compat: { listFeverItems } });
        const response = await fever(harness.app, query);
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
            auth: 1,
            items: [],
            total_items: 0,
        });
        expect(listFeverItems).toHaveBeenCalledWith(72, cursor);
    });

    it.each([
        'items&since_id=1&max_id=2',
        'items&since_id=abc',
        'items&since_id=',
        'items&max_id=-1',
        'items&since_id=9007199254740992',
    ])('items reject ?%s', async (query) => {
        const listFeverItems = vi.fn(() =>
            Effect.succeed({ total: 0, entries: [] }),
        );
        const harness = makeHarness({ compat: { listFeverItems } });
        const response = await fever(harness.app, query);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ api_version: 3, auth: 0 });
        expect(listFeverItems).not.toHaveBeenCalled();
    });

    it('reads item cursors only when items are requested', async () => {
        const listFeverItems = vi.fn(() =>
            Effect.succeed({ total: 0, entries: [] }),
        );
        const harness = makeHarness({ compat: { listFeverItems } });
        const response = await fever(harness.app, 'since_id=abc&max_id=-1');
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
            api_version: 3,
            auth: 1,
            last_refreshed_on_time: 1_800_000_000,
        });
        expect(listFeverItems).not.toHaveBeenCalled();
    });

    it('applies the token rate limit before reading item cursors', async () => {
        const harness = makeHarness({
            syncRateLimit: (_env, rateKey) =>
                rateKey === 'compat:fever:token:91'
                    ? Effect.fail(new RateLimited())
                    : Effect.void,
        });
        const response = await fever(harness.app, 'items&since_id=abc');
        expect(response.status).toBe(429);
        expect(await response.json()).toEqual({ api_version: 3, auth: 1 });
    });

    it('reads flags from the form body as well as the query string', async () => {
        const harness = makeHarness({});
        const response = await fever(harness.app, 'api', {
            unread_item_ids: '',
            saved_item_ids: '',
        });
        expect(await response.json()).toEqual({
            api_version: 3,
            auth: 1,
            last_refreshed_on_time: 1_800_000_000,
            unread_item_ids: '4660,4661',
            saved_item_ids: '4660',
        });
    });

    it.each([
        { name: 'an empty API key', apiKey: '' },
        { name: 'a 33-character API key', apiKey: `${key}0` },
    ])('rejects $name before verification', async ({ apiKey }) => {
        const harness = makeHarness({});
        const response = await harness.app.request(
            '/api/fever/?api',
            formRequest(new URLSearchParams({ api_key: apiKey })),
            {} as Env,
        );
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ api_version: 3, auth: 0 });
        expect(harness.authenticateFeverApiKey).not.toHaveBeenCalled();
    });

    it.each<{
        readonly fields: Record<string, string>;
        readonly read?: readonly [number, number, boolean];
        readonly starred?: readonly [number, number, boolean];
    }>([
        { fields: { as: 'read', id: '4660' }, read: [72, 4_660, true] },
        { fields: { as: 'unread', id: '4660' }, read: [72, 4_660, false] },
        { fields: { as: 'saved', id: '4660' }, starred: [72, 4_660, true] },
        { fields: { as: 'unsaved', id: '4660' }, starred: [72, 4_660, false] },
        {
            fields: {
                as: 'saved',
                id: 'tag:google.com,2005:reader/item/0000000000001234',
            },
            starred: [72, 4_660, true],
        },
        // Feed and group marks carry no item ID and change nothing.
        { fields: { mark: 'feed', as: 'read', id: '8', before: '1800000000' } },
        {
            fields: {
                mark: 'group',
                as: 'read',
                id: '3',
                before: '1800000000',
            },
        },
        { fields: { mark: 'items', as: 'read', id: '4660' } },
        { fields: { as: 'read', id: 'not-an-item' } },
        { fields: { as: 'read', id: '0' } },
        { fields: { as: 'read' } },
        { fields: { as: 'archived', id: '4660' } },
        { fields: { id: '4660' } },
    ])('mark with $fields', async ({ fields, read, starred }) => {
        const setRead = vi.fn(() => Effect.die('unused'));
        const setStarred = vi.fn(() => Effect.die('unused'));
        if (read !== undefined) setRead.mockReturnValue(Effect.void as never);
        if (starred !== undefined) {
            setStarred.mockReturnValue(Effect.void as never);
        }
        const harness = makeHarness({
            reader: { setRead, setStarred } as Partial<ReaderService>,
        });
        const response = await fever(harness.app, 'api', {
            mark: 'item',
            ...fields,
        });
        expect(await response.json()).toMatchObject({ auth: 1 });
        if (read === undefined) expect(setRead).not.toHaveBeenCalled();
        else expect(setRead).toHaveBeenCalledWith(...read);
        if (starred === undefined) expect(setStarred).not.toHaveBeenCalled();
        else expect(setStarred).toHaveBeenCalledWith(...starred);
    });
});
