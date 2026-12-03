import { env } from 'cloudflare:workers';
import { Effect, Layer } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { Database } from '../db/database';
import { JobOrchestrator } from '../jobs';
import { ManualRefresh } from './manual';
import { RefreshConfig } from './runtime';

const now = 2_100_100_000_000;
const userId = 610_001;
const feedId = 610_002;
const otherFeedId = 610_004;

const command = {
    operationId: 'feed-refresh:manual:generated',
    created: true,
    job: {
        id: 3,
        operationId: 'feed-refresh:manual:generated',
        feedId,
        trigger: 'manual' as const,
        state: 'pending' as const,
        attemptCount: 0,
        maxAttempts: 8,
        availableAt: now,
    },
};

const setup = (success = true) => {
    const limit = vi.fn(() => Promise.resolve({ success }));
    const requestManualRefresh = vi.fn(() => Effect.succeed(command));
    const dispatchOutbox = vi.fn(() =>
        Effect.succeed({ leased: 1, sent: 1, released: 0, ambiguous: 0 }),
    );
    const services = ManualRefresh.layer({ limit }).pipe(
        Layer.provide(
            Layer.mergeAll(
                Database.layer(env.DB),
                Layer.succeed(RefreshConfig, {
                    schedulerEnabled: true,
                    dispatchEnabled: true,
                    dueLimit: 5,
                }),
                Layer.succeed(JobOrchestrator, {
                    requestManualRefresh,
                    dispatchOutbox,
                } as unknown as JobOrchestrator['Service']),
            ),
        ),
    );
    const request = (feed: number, key: string | null) =>
        Effect.runPromise(
            ManualRefresh.use((manual) =>
                manual.request(userId, feed, key),
            ).pipe(Effect.provide(services)),
        );
    return { limit, requestManualRefresh, dispatchOutbox, request };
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
        ...[feedId, otherFeedId].map((id) =>
            env.DB.prepare(
                `INSERT INTO feeds (
                    id, name, feed_url, next_refresh_at, created_at, updated_at
                ) VALUES (?, 'Manual refresh', ?, ?, ?, ?)`,
            ).bind(
                id,
                `https://manual-${id}.example.test/feed.xml`,
                now,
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
    ]);
});

describe('manual refresh', () => {
    it('rate limits per user, derives the operation from the key, and dispatches', async () => {
        const { limit, requestManualRefresh, dispatchOutbox, request } =
            setup();

        await expect(request(feedId, 'manual-click-1')).resolves.toBe(command);

        expect(limit).toHaveBeenCalledWith({ key: `refresh:${userId}` });
        expect(requestManualRefresh).toHaveBeenCalledWith(
            feedId,
            expect.stringMatching(
                new RegExp(
                    `^feed-refresh:manual:${userId}:${feedId}:[a-f0-9]{64}$`,
                    'u',
                ),
            ),
        );
        expect(dispatchOutbox).toHaveBeenCalledWith(1);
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
        expect(limited.requestManualRefresh).not.toHaveBeenCalled();

        const invalid = setup();
        await expect(
            invalid.request(feedId, 'k'.repeat(129)),
        ).rejects.toMatchObject({ _tag: 'ValidationError' });
        expect(invalid.requestManualRefresh).not.toHaveBeenCalled();
    });
});
