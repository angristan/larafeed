import { env } from 'cloudflare:workers';
import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { Database } from '../db/database';
import { NotFound } from '../errors';
import { makeD1 } from '../infrastructure/d1';
import { FaviconAssets } from './assets';
import { FaviconConflict, Favicons } from './service';

const d1 = makeD1(env.DB);
const now = 1_900_000_000_000;
const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M0 0h32v32H0z"/></svg>';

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
                Favicons.layer({ images: env.IMAGES, fetch }).pipe(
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
                        next_refresh_at, created_at, updated_at
                    ) VALUES (?, 'Favicon feed', ?, ?, ?, ?, ?, ?)`,
                bindings: [
                    input.feedId,
                    `https://favicon-${input.feedId}.example.test/feed.xml`,
                    `https://favicon-${input.feedId}.example.test/articles`,
                    `https://favicon-${input.feedId}.example.test/feed-icon.png`,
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
    it('enforces subscription ownership and refreshes stale favicons', async () => {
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

        const refreshed = await run(fetch, now + 1, (favicons) =>
            favicons.refreshIfStale(feedId),
        );
        expect(refreshed).toMatchObject({
            feedId,
            faviconUrl: `${site}/icon.svg`,
            faviconAssetHash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
        await expect(faviconRow(feedId)).resolves.toEqual({
            favicon_url: `${site}/icon.svg`,
            favicon_asset_hash: refreshed?.faviconAssetHash,
            favicon_is_dark: null,
            favicon_updated_at: now + 1,
        });

        fetch.mockClear();
        await expect(
            run(fetch, now + 2, (favicons) => favicons.refreshIfStale(feedId)),
        ).resolves.toBeNull();
        expect(fetch).not.toHaveBeenCalled();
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
            run(fetch, now + 1, (favicons) => favicons.refreshIfStale(feedId)),
        ).rejects.toBeInstanceOf(FaviconConflict);
        await expect(faviconRow(feedId)).resolves.toEqual({
            favicon_url: null,
            favicon_asset_hash: null,
            favicon_is_dark: null,
            favicon_updated_at: null,
        });
    });
});
