import {
    ApiErrorResponse,
    ReaderCategoryListResponse,
    ReaderCountsResponse,
    ReaderEntryDetail,
    ReaderEntryListResponse,
    ReaderInteractionResponse,
    ReaderReadThroughListResponse,
    ReaderReadThroughResponse,
    ReaderSubscriptionListResponse,
} from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';

import type { AuthConfig } from '../auth/config';
import { CsrfInvalid, Unauthenticated } from '../auth/errors';
import type {
    AuthenticatedSession,
    AuthRuntime,
    AuthService,
    MutationRequestMetadata,
} from '../auth/service';
import { StorageError } from '../errors';
import { Auth } from '../http/route';
import { registerReaderRoutes } from './routes';
import { Reader, type ReaderEntryQuery, type ReaderService } from './service';

const origin = 'https://larafeed-test.stanislas.cloud';
const config: AuthConfig = {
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
const entry = {
    id: 31,
    feedId: 21,
    title: 'Entry',
    url: 'https://example.test/entry',
    author: null,
    publishedAt: 100,
    createdAt: 101,
    feedName: 'Feed',
    customFeedName: null,
    faviconUrl: null,
    faviconIsDark: null,
    read: false,
    starred: false,
    archived: false,
};
const detail = {
    ...entry,
    contentHtml: '<p>Content</p>',
    readChangedAt: null,
    starredAt: null,
    archivedAt: null,
};
const interaction = {
    entryId: entry.id,
    feedId: entry.feedId,
    read: true,
    readChangedAt: 200,
    starred: false,
    starredAt: null,
    archived: false,
    archivedAt: null,
};

const makeAuthService = (overrides: Partial<AuthService> = {}): AuthService =>
    ({
        authenticateSession: () => Effect.succeed(session),
        authorizeMutation: () => Effect.void,
        ...overrides,
    }) as AuthService;

const makeReaderService = (
    overrides: Partial<ReaderService> = {},
): ReaderService =>
    ({
        listCategories: () =>
            Effect.succeed({ categories: [{ id: 11, name: 'Tech' }] }),
        listSubscriptions: () =>
            Effect.succeed({
                subscriptions: [
                    {
                        feedId: 21,
                        categoryId: 11,
                        feedName: 'Feed',
                        customFeedName: null,
                        faviconUrl: null,
                        faviconIsDark: null,
                        totalCount: 1,
                        unreadCount: 1,
                    },
                ],
            }),
        getCounts: () =>
            Effect.succeed({ total: 1, unread: 1, read: 0, starred: 0 }),
        listEntryPage: () =>
            Effect.succeed({
                entries: [entry],
                total: 1,
                nextCursor: null,
            }),
        findEntry: () => Effect.succeed(detail),
        setRead: () => Effect.succeed(interaction),
        setStarred: () =>
            Effect.succeed({
                ...interaction,
                read: false,
                readChangedAt: null,
                starred: true,
                starredAt: 201,
            }),
        setArchived: () =>
            Effect.succeed({
                ...interaction,
                read: false,
                readChangedAt: null,
                archived: true,
                archivedAt: 202,
            }),
        advanceReadThrough: () =>
            Effect.succeed({ feedId: 21, readThroughEntryId: 31 }),
        ...overrides,
    }) as ReaderService;

const makeApp = (
    readerService: ReaderService = makeReaderService(),
    authService: AuthService = makeAuthService(),
) => {
    const app = new Hono<{ Bindings: Env }>();
    const auth: AuthRuntime = { config, service: authService };
    registerReaderRoutes(app, {
        services: () =>
            Layer.merge(
                Layer.succeed(Auth, auth),
                Layer.succeed(Reader, readerService),
            ),
    });
    return app;
};

const cookie = `${config.sessionCookie.name}=session-secret`;
const csrfCookie = `${config.csrfCookie.name}=csrf-secret`;
const get = { headers: { Cookie: cookie } };
const put = (body: unknown) => ({
    method: 'PUT',
    headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        'X-CSRF-Token': 'csrf-secret',
        Cookie: `${cookie}; ${csrfCookie}`,
    },
    body: JSON.stringify(body),
});
const decodeResponse = async <S extends Schema.ConstraintDecoder<unknown>>(
    response: Response,
    schema: S,
): Promise<S['Type']> =>
    Schema.decodeUnknownSync(schema)(await response.json());
const expectNoStore = (response: Response) =>
    expect(response.headers.get('cache-control')).toBe('no-store');

describe('reader routes', () => {
    it('authenticates and schema-encodes all reader GET responses', async () => {
        const authenticateSession = vi.fn(() => Effect.succeed(session));
        const app = makeApp(
            makeReaderService(),
            makeAuthService({ authenticateSession }),
        );
        const cases = [
            ['/api/categories', ReaderCategoryListResponse],
            ['/api/subscriptions', ReaderSubscriptionListResponse],
            ['/api/entries/counts', ReaderCountsResponse],
            ['/api/entries', ReaderEntryListResponse],
            ['/api/entries/31', ReaderEntryDetail],
        ] as const;

        for (const [path, schema] of cases) {
            const response = await app.request(path, get);
            expect(response.status).toBe(200);
            expectNoStore(response);
            await expect(
                decodeResponse(response, schema),
            ).resolves.toBeDefined();
        }
        expect(authenticateSession).toHaveBeenCalledTimes(cases.length);
        expect(authenticateSession).toHaveBeenCalledWith('session-secret');
    });

    it('parses complete entry queries and rejects ambiguous or unbounded input', async () => {
        const listEntryPage = vi.fn(
            (_userId: number, _query: ReaderEntryQuery) =>
                Effect.succeed({
                    entries: [entry],
                    total: null,
                    nextCursor: null,
                }),
        );
        const app = makeApp(makeReaderService({ listEntryPage }));
        const response = await app.request(
            '/api/entries?category_id=11&filter=favorites&order_by=created_at&cursor=1900000000000%3A44&page_size=50',
            get,
        );
        expect(response.status).toBe(200);
        expect(listEntryPage).toHaveBeenCalledWith(session.user.id, {
            scope: { type: 'category', id: 11 },
            filter: 'favorites',
            orderBy: 'created_at',
            cursor: { orderValue: 1_900_000_000_000, id: 44 },
            pageSize: 50,
        });

        const probe = await app.request(
            '/api/entries?order_by=created_at&page_size=1&created_from=1900000000001',
            get,
        );
        expect(probe.status).toBe(200);
        expect(listEntryPage).toHaveBeenLastCalledWith(session.user.id, {
            scope: { type: 'all' },
            filter: 'all',
            orderBy: 'created_at',
            cursor: null,
            pageSize: 1,
            range: { from: 1_900_000_000_001 },
        });

        for (const query of [
            'feed_id=21&category_id=11',
            'filter=unknown',
            'order_by=title',
            'cursor=abc',
            'cursor=1%3A',
            'cursor=-1%3A2',
            'page=1',
            'page_size=101',
            'page_size=010',
            'page_size=1e1',
            'feed_id=9007199254740992',
            'filter=',
            'cursor=',
            'feed_id=1&feed_id=2',
            'unexpected=true',
            // The bound applies to the order column, so it needs created_at.
            'created_from=1900000000000',
            'order_by=created_at&created_from=0',
            'order_by=created_at&created_from=abc',
        ]) {
            const invalid = await app.request(`/api/entries?${query}`, get);
            expect(invalid.status).toBe(400);
            expectNoStore(invalid);
            await expect(
                decodeResponse(invalid, ApiErrorResponse),
            ).resolves.toMatchObject({
                error: { code: 'validation_error' },
            });
        }
        expect(listEntryPage).toHaveBeenCalledTimes(2);
    });

    it('passes desired states through authenticated CSRF-protected PUT routes', async () => {
        const setRead = vi.fn(() => Effect.succeed(interaction));
        const setStarred = vi.fn(() => Effect.succeed(interaction));
        const setArchived = vi.fn(() => Effect.succeed(interaction));
        const advanceReadThrough = vi.fn(() =>
            Effect.succeed({ feedId: 21, readThroughEntryId: 31 }),
        );
        let metadata: MutationRequestMetadata | undefined;
        const authorizeMutation = vi.fn(
            (
                _session: AuthenticatedSession,
                input: MutationRequestMetadata,
            ) => {
                metadata = input;
                return Effect.succeed(undefined);
            },
        );
        const app = makeApp(
            makeReaderService({
                setRead,
                setStarred,
                setArchived,
                advanceReadThrough,
            }),
            makeAuthService({ authorizeMutation }),
        );

        const read = await app.request(
            '/api/entries/31/read',
            put({ read: true }),
        );
        const star = await app.request(
            '/api/entries/31/star',
            put({ starred: false }),
        );
        const archive = await app.request(
            '/api/entries/31/archive',
            put({ archived: true }),
        );
        const readThrough = await app.request(
            '/api/subscriptions/21/read-through',
            put({}),
        );

        for (const response of [read, star, archive]) {
            expect(response.status).toBe(200);
            expectNoStore(response);
            await expect(
                decodeResponse(response, ReaderInteractionResponse),
            ).resolves.toBeDefined();
        }
        await expect(
            decodeResponse(readThrough, ReaderReadThroughResponse),
        ).resolves.toEqual({ feedId: 21, readThroughEntryId: 31 });
        expect(setRead).toHaveBeenCalledWith(7, 31, true);
        expect(setStarred).toHaveBeenCalledWith(7, 31, false);
        expect(setArchived).toHaveBeenCalledWith(7, 31, true);
        expect(advanceReadThrough).toHaveBeenCalledWith(7, 21);
        expect(metadata).toEqual({
            method: 'PUT',
            origin,
            contentType: 'application/json',
            csrfCookieToken: 'csrf-secret',
            csrfHeaderToken: 'csrf-secret',
        });
        expect(authorizeMutation).toHaveBeenCalledTimes(4);
    });

    it('marks a category or the whole library read in one CSRF-protected request', async () => {
        const advanceReadThroughScope = vi.fn(() =>
            Effect.succeed([
                { feedId: 21, readThroughEntryId: 31 },
                { feedId: 22, readThroughEntryId: null },
            ]),
        );
        const authorizeMutation = vi.fn(() => Effect.succeed(undefined));
        const app = makeApp(
            makeReaderService({ advanceReadThroughScope }),
            makeAuthService({ authorizeMutation }),
        );

        const category = await app.request(
            '/api/categories/4/read-through',
            put({}),
        );
        const all = await app.request(
            '/api/subscriptions/read-through',
            put({}),
        );
        for (const response of [category, all]) {
            expect(response.status).toBe(200);
            expectNoStore(response);
            await expect(
                decodeResponse(response, ReaderReadThroughListResponse),
            ).resolves.toEqual({
                subscriptions: [
                    { feedId: 21, readThroughEntryId: 31 },
                    { feedId: 22, readThroughEntryId: null },
                ],
            });
        }
        expect(advanceReadThroughScope).toHaveBeenNthCalledWith(1, 7, {
            type: 'category',
            id: 4,
        });
        expect(advanceReadThroughScope).toHaveBeenNthCalledWith(2, 7, {
            type: 'all',
        });
        expect(authorizeMutation).toHaveBeenCalledTimes(2);

        const invalid = await app.request(
            '/api/categories/0/read-through',
            put({}),
        );
        expect(invalid.status).toBe(400);
        expect(advanceReadThroughScope).toHaveBeenCalledTimes(2);
    });

    it('accepts only {} as an empty JSON body', async () => {
        const advanceReadThroughScope = vi.fn(() => Effect.succeed([]));
        const app = makeApp(makeReaderService({ advanceReadThroughScope }));
        const send = (body: string) =>
            app.request('/api/subscriptions/read-through', {
                ...put({}),
                body,
            });

        for (const body of ['[]', '{"a":1}', '"x"', '1', 'null', '{']) {
            const response = await send(body);
            expect(response.status, body).toBe(400);
            expectNoStore(response);
            await expect(response.json(), body).resolves.toEqual({
                error: { code: 'validation_error', message: 'Invalid request' },
            });
        }
        expect(advanceReadThroughScope).not.toHaveBeenCalled();
        expect((await send('{}')).status).toBe(200);
    });

    it('rejects missing authentication, CSRF failures, and excess JSON fields safely', async () => {
        const unauthenticated = makeApp(
            makeReaderService(),
            makeAuthService({
                authenticateSession: () => Effect.fail(new Unauthenticated()),
            }),
        );
        const anonymous = await unauthenticated.request('/api/categories');
        expect(anonymous.status).toBe(401);
        await expect(
            decodeResponse(anonymous, ApiErrorResponse),
        ).resolves.toMatchObject({ error: { code: 'unauthenticated' } });

        const setRead = vi.fn(() => Effect.succeed(interaction));
        const csrfFailure = makeApp(
            makeReaderService({ setRead }),
            makeAuthService({
                authorizeMutation: () => Effect.fail(new CsrfInvalid()),
            }),
        );
        const forbidden = await csrfFailure.request(
            '/api/entries/31/read',
            put({ read: true }),
        );
        expect(forbidden.status).toBe(403);
        expect(setRead).not.toHaveBeenCalled();

        const excess = await makeApp(makeReaderService({ setRead })).request(
            '/api/entries/31/read',
            put({ read: true, toggle: true }),
        );
        expect(excess.status).toBe(400);
        expect(setRead).not.toHaveBeenCalled();
    });

    it('never exposes storage causes, defects, or invalid encoded responses', async () => {
        const failures = [
            Effect.fail(
                new StorageError({ cause: new Error('database-secret') }),
            ),
            Effect.die(new Error('private defect')),
            Effect.succeed({ categories: [{ id: 0, name: '' }] }),
        ];

        for (const failure of failures) {
            const response = await makeApp(
                makeReaderService({ listCategories: () => failure }),
            ).request('/api/categories', get);
            const text = await response.text();
            expect([500, 503]).toContain(response.status);
            expectNoStore(response);
            expect(text).not.toContain('database-secret');
            expect(text).not.toContain('private query');
            expect(text).not.toContain('private defect');
            expect(() =>
                Schema.decodeUnknownSync(ApiErrorResponse)(JSON.parse(text)),
            ).not.toThrow();
        }
    });
});
