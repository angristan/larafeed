import { env } from 'cloudflare:workers';
import { Effect, Layer } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { Database } from '../db/database';
import { ManualRefresh } from './manual';
import { Refresh, type RefreshStart } from './service';

const now = Date.now();
const userId = 610_001;
const feedId = 610_002;
const otherFeedId = 610_004;
const cooledFeedId = 610_005;

const setup = (success = true) => {
    const limit = vi.fn(() => Promise.resolve({ success }));
    const started: RefreshStart[] = [];
    const start = vi.fn((refreshes: readonly RefreshStart[]) =>
        Effect.sync(() => {
            started.push(...refreshes);
            return { started: refreshes.length };
        }),
    );
    const services = ManualRefresh.layer({ limit }).pipe(
        Layer.provide(
            Refresh.layer({
                start,
                processor: () => Effect.die('not called'),
            }),
        ),
        Layer.provide(Database.layer(env.DB)),
    );
    const request = (feed: number, key: string | null, user = userId) =>
        Effect.runPromise(
            ManualRefresh.use((manual) => manual.request(user, feed, key)).pipe(
                Effect.provide(services),
            ),
        );
    return { limit, start, started, request };
};

beforeAll(async () => {
    const categoryId = 610_003;
    await env.DB.batch([
        env.DB.prepare(
            `INSERT INTO users (
                id, webauthn_user_handle, username, email,
                display_name, created_at, updated_at
            ) VALUES (?, ?, 'manual-refresh', 'manual-refresh@example.test',
                'Manual refresh', ?, ?)`,
        ).bind(userId, new Uint8Array(32).fill(61), now, now),
        ...[feedId, otherFeedId, cooledFeedId].map((id) =>
            env.DB.prepare(
                `INSERT INTO feeds (
                    id, name, feed_url, next_refresh_at,
                    last_successful_refresh_at, created_at, updated_at
                ) VALUES (?, 'Manual refresh', ?, ?, ?, ?, ?)`,
            ).bind(
                id,
                `https://manual-${id}.example.test/feed.xml`,
                now + 3_600_000,
                // Refreshed one minute ago, or ten.
                id === cooledFeedId ? now - 60_000 : now - 600_000,
                now,
                now,
            ),
        ),
        env.DB.prepare(
            `INSERT INTO subscription_categories (
                id, user_id, name, created_at, updated_at
            ) VALUES (?, ?, 'Manual', ?, ?)`,
        ).bind(categoryId, userId, now, now),
        env.DB.prepare(
            `INSERT INTO feed_subscriptions (
                user_id, feed_id, category_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)`,
        ).bind(userId, feedId, categoryId, now, now),
        env.DB.prepare(
            `INSERT INTO feed_subscriptions (
                user_id, feed_id, category_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)`,
        ).bind(userId, cooledFeedId, categoryId, now, now),
    ]);
});

describe('manual refresh', () => {
    it('starts an instance at the feed slot, named by the user and key', async () => {
        const { limit, started, request } = setup();

        const first = await request(feedId, 'manual-click-1');
        const again = await request(feedId, 'manual-click-1');
        const otherKey = await request(feedId, 'manual-click-2');

        expect(limit).toHaveBeenCalledWith({ key: `refresh:${userId}` });
        expect(first.operationId).toMatch(
            new RegExp(`^refresh-manual-${feedId}-[a-f0-9]{32}$`, 'u'),
        );
        expect(again).toEqual(first);
        expect(otherKey.operationId).not.toBe(first.operationId);
        expect(started[0]).toEqual({
            id: first.operationId,
            target: { feedId, slot: now + 3_600_000 },
        });
    });

    it('gives each request without a key its own instance', async () => {
        const { request } = setup();

        const [a, b] = [
            await request(feedId, null),
            await request(feedId, null),
        ];
        expect(a.operationId).not.toBe(b.operationId);
    });

    it('refuses a feed refreshed less than five minutes ago', async () => {
        const { start, request } = setup();

        await expect(request(cooledFeedId, null)).rejects.toMatchObject({
            _tag: 'ManualRefreshCooldownError',
            retryAt: now - 60_000 + 5 * 60_000,
        });
        expect(start).not.toHaveBeenCalled();
    });

    it('hides feeds the user does not follow', async () => {
        const { limit, request } = setup();

        await expect(request(otherFeedId, null)).rejects.toMatchObject({
            _tag: 'NotFound',
        });
        expect(limit).not.toHaveBeenCalled();
    });

    it('rejects rate-limited requests and invalid idempotency keys', async () => {
        const limited = setup(false);
        await expect(limited.request(feedId, null)).rejects.toMatchObject({
            _tag: 'RateLimited',
        });
        expect(limited.start).not.toHaveBeenCalled();

        const invalid = setup();
        await expect(
            invalid.request(feedId, 'k'.repeat(129)),
        ).rejects.toMatchObject({ _tag: 'ValidationError' });
        expect(invalid.start).not.toHaveBeenCalled();
    });
});
