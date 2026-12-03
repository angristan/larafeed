import { env } from 'cloudflare:workers';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { Database } from '../db/database';
import { NotFound } from '../errors';
import { d1 } from '../test/d1';
import { FaviconAssets } from './assets';
import {
    FAVICON_RETRY_AFTER_MS,
    FAVICON_STALE_AFTER_MS,
    type FaviconStart,
    Favicons,
} from './service';

const now = 1_900_000_000_000;
const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M0 0h32v32H0z"/></svg>';

/** The workflow instances the service started. */
let started: FaviconStart[] = [];

/** Runs `use` with the Favicons service at `time`, fetching with `fetch`. */
const run = <A, E>(
    fetch: typeof globalThis.fetch,
    time: number,
    use: (favicons: Favicons['Service']) => Effect.Effect<A, E>,
) =>
    Effect.runPromise(
        TestClock.setTime(time).pipe(
            Effect.andThen(Favicons.use(use)),
            Effect.provide(
                Favicons.layer({
                    images: env.IMAGES,
                    fetch,
                    start: (starts) =>
                        Effect.sync(() => {
                            started.push(...starts);
                            return { started: starts.length };
                        }),
                }).pipe(
                    Layer.provide(FaviconAssets.layer),
                    Layer.provide(Database.layer(env.DB)),
                ),
            ),
            Effect.provide(TestClock.layer()),
        ),
    );

const insertFeed = (input: {
    readonly userId: number;
    readonly otherId: number;
    readonly feedId: number;
    readonly categoryId: number;
    readonly faviconUpdatedAt?: number | null;
}) =>
    Effect.runPromise(
        d1.batch([
            ...[input.userId, input.otherId].map((id) => ({
                sql: `INSERT INTO users (
                        id, webauthn_user_handle, username, email,
                        display_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 'Favicon user', ?, ?)`,
                bindings: [
                    id,
                    new Uint8Array(32).fill(id % 255),
                    `favicon-${id}`,
                    `favicon-${id}@example.test`,
                    now,
                    now,
                ],
            })),
            {
                sql: `INSERT INTO feeds (
                        id, name, feed_url, site_url, feed_favicon_url,
                        favicon_updated_at, next_refresh_at, created_at,
                        updated_at
                    ) VALUES (?, 'Favicon feed', ?, ?, ?, ?, ?, ?, ?)`,
                bindings: [
                    input.feedId,
                    `https://favicon-${input.feedId}.example.test/feed.xml`,
                    `https://favicon-${input.feedId}.example.test/articles`,
                    `https://favicon-${input.feedId}.example.test/feed-icon.png`,
                    input.faviconUpdatedAt ?? null,
                    now,
                    now,
                    now,
                ],
            },
            {
                sql: `INSERT INTO subscription_categories (
                        id, user_id, name, created_at, updated_at
                    ) VALUES (?, ?, 'Favicons', ?, ?)`,
                bindings: [input.categoryId, input.userId, now, now],
            },
            {
                sql: `INSERT INTO feed_subscriptions (
                        user_id, feed_id, category_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?)`,
                bindings: [
                    input.userId,
                    input.feedId,
                    input.categoryId,
                    now,
                    now,
                ],
            },
        ]),
    );

const faviconRow = (feedId: number) =>
    Effect.runPromise(
        d1.first({
            sql: `SELECT favicon_url, favicon_asset_hash, favicon_is_dark,
                    favicon_updated_at
                FROM feeds WHERE id = ?`,
            bindings: [feedId],
        }),
    );

describe('favicon service', () => {
    it('enforces subscription ownership and refreshes a target once', async () => {
        const feedId = 961_001;
        await insertFeed({
            userId: 960_001,
            otherId: 960_002,
            feedId,
            categoryId: 962_001,
        });
        const site = `https://favicon-${feedId}.example.test`;
        const fetch = vi.fn(async (input: URL | RequestInfo) => {
            const url = input instanceof URL ? input.href : String(input);
            if (url === `${site}/articles`)
                return new Response('<link rel="icon" href="/icon.svg">', {
                    headers: { 'content-type': 'text/html' },
                });
            if (url === `${site}/icon.svg`)
                return new Response(svg, {
                    headers: { 'content-type': 'image/svg+xml' },
                });
            return new Response('missing', { status: 404 });
        });

        await expect(
            run(fetch, now, (favicons) => favicons.findOwned(960_001, feedId)),
        ).resolves.toEqual({
            feedId,
            feedUrl: `${site}/feed.xml`,
            siteUrl: `${site}/articles`,
            feedFaviconUrl: `${site}/feed-icon.png`,
            faviconUrl: null,
            faviconAssetHash: null,
            faviconIsDark: null,
            faviconUpdatedAt: null,
        });
        await expect(
            run(fetch, now, (favicons) => favicons.findOwned(960_002, feedId)),
        ).rejects.toBeInstanceOf(NotFound);

        const target = { feedId, since: null };
        await expect(
            run(fetch, now + 1, (favicons) => favicons.refreshTarget(target)),
        ).resolves.toBe('refreshed');
        await expect(faviconRow(feedId)).resolves.toEqual({
            favicon_url: `${site}/icon.svg`,
            favicon_asset_hash: expect.stringMatching(/^[a-f0-9]{64}$/u),
            favicon_is_dark: null,
            favicon_updated_at: now + 1,
        });

        // The same refresh again, as a retried workflow step would run it.
        fetch.mockClear();
        await expect(
            run(fetch, now + 2, (favicons) => favicons.refreshTarget(target)),
        ).resolves.toBe('superseded');
        expect(fetch).not.toHaveBeenCalled();
        await expect(faviconRow(feedId)).resolves.toMatchObject({
            favicon_updated_at: now + 1,
        });
    });

    it('keeps a favicon whose feed changed while the refresh ran', async () => {
        const feedId = 961_101;
        await insertFeed({
            userId: 960_101,
            otherId: 960_102,
            feedId,
            categoryId: 962_101,
        });
        const fetch = vi.fn(async () => {
            await Effect.runPromise(
                d1.run({
                    sql: 'UPDATE feeds SET feed_favicon_url = ? WHERE id = ?',
                    bindings: [
                        'https://elsewhere.example.test/icon.png',
                        feedId,
                    ],
                }),
            );
            return new Response('missing', { status: 404 });
        });

        await expect(
            run(fetch, now + 1, (favicons) =>
                favicons.refreshTarget({ feedId, since: null }),
            ),
        ).resolves.toBe('superseded');
        await expect(faviconRow(feedId)).resolves.toEqual({
            favicon_url: null,
            favicon_asset_hash: null,
            favicon_is_dark: null,
            favicon_updated_at: null,
        });
    });

    it('starts refreshes for stale favicons of subscribed feeds only', async () => {
        started = [];
        const fresh = now - 60_000;
        const old = now - FAVICON_STALE_AFTER_MS - 1;
        await insertFeed({
            userId: 960_201,
            otherId: 960_202,
            feedId: 961_201,
            categoryId: 962_201,
        });
        await insertFeed({
            userId: 960_203,
            otherId: 960_204,
            feedId: 961_202,
            categoryId: 962_202,
            faviconUpdatedAt: old,
        });
        await insertFeed({
            userId: 960_205,
            otherId: 960_206,
            feedId: 961_203,
            categoryId: 962_203,
            faviconUpdatedAt: fresh,
        });
        // Stale, but nobody subscribes anymore.
        await insertFeed({
            userId: 960_207,
            otherId: 960_208,
            feedId: 961_204,
            categoryId: 962_204,
        });
        await Effect.runPromise(
            d1.run({
                sql: 'DELETE FROM feed_subscriptions WHERE feed_id = ?',
                bindings: [961_204],
            }),
        );
        const fetch = vi.fn<typeof globalThis.fetch>();

        await run(fetch, now, (favicons) => favicons.scheduleStale(10));
        // Feeds of other tests in this file may be stale too.
        expect(
            started.filter(({ target }) => target.feedId >= 961_201),
        ).toEqual([
            {
                id: 'favicon-961201-none',
                target: { feedId: 961_201, since: null },
            },
            {
                id: `favicon-961202-${old}`,
                target: { feedId: 961_202, since: old },
            },
        ]);

        started = [];
        await expect(
            run(fetch, now, (favicons) => favicons.scheduleFeed(961_203)),
        ).resolves.toBe(false);
        await expect(
            run(fetch, now, (favicons) => favicons.scheduleFeed(961_202)),
        ).resolves.toBe(true);
        await run(fetch, now, (favicons) =>
            favicons.refreshNow({ feedId: 961_203, faviconUpdatedAt: fresh }),
        );
        await run(fetch, now, (favicons) =>
            favicons.refreshNow({ feedId: 961_203, faviconUpdatedAt: fresh }),
        );
        expect(started.map(({ target }) => target)).toEqual([
            { feedId: 961_202, since: old },
            { feedId: 961_203, since: fresh },
            { feedId: 961_203, since: fresh },
        ]);
        // Each click of the refresh button is its own instance.
        expect(started[1]?.id).toMatch(/^favicon-manual-961203-/u);
        expect(started[1]?.id).not.toBe(started[2]?.id);
        expect(fetch).not.toHaveBeenCalled();
    });

    it('postpones a stale favicon that failed, and only that one', async () => {
        const stale = 961_301;
        const recent = 961_302;
        const fresh = now - 60_000;
        await insertFeed({
            userId: 960_301,
            otherId: 960_302,
            feedId: stale,
            categoryId: 962_301,
        });
        await insertFeed({
            userId: 960_303,
            otherId: 960_304,
            feedId: recent,
            categoryId: 962_302,
            faviconUpdatedAt: fresh,
        });
        const fetch = vi.fn<typeof globalThis.fetch>();
        const postpone = (feedId: number, since: number | null) =>
            run(fetch, now, (favicons) => favicons.postpone({ feedId, since }));

        // A target that no longer matches changes nothing.
        await expect(postpone(stale, fresh)).resolves.toBe(false);
        await expect(postpone(recent, fresh)).resolves.toBe(false);
        await expect(faviconRow(recent)).resolves.toMatchObject({
            favicon_updated_at: fresh,
        });

        await expect(postpone(stale, null)).resolves.toBe(true);
        await expect(faviconRow(stale)).resolves.toMatchObject({
            favicon_updated_at:
                now - FAVICON_STALE_AFTER_MS + FAVICON_RETRY_AFTER_MS,
        });
        started = [];
        await run(fetch, now + FAVICON_RETRY_AFTER_MS - 1, (favicons) =>
            favicons.scheduleFeed(stale),
        );
        expect(started).toEqual([]);
        await run(fetch, now + FAVICON_RETRY_AFTER_MS + 1, (favicons) =>
            favicons.scheduleFeed(stale),
        );
        expect(started).toHaveLength(1);
    });
});
