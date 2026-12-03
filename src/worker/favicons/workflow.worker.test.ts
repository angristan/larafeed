import { env, introspectWorkflowInstance } from 'cloudflare:test';
import { Effect } from 'effect';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { d1 } from '../test/d1';
import { handleFaviconCron } from './cron';
import {
    FAVICON_RETRY_AFTER_MS,
    FAVICON_STALE_AFTER_MS,
    scheduledFaviconId,
} from './service';

const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path d="M0 0h32v32H0z"/></svg>';

let pages: Record<string, () => Response> = {};
// One spy for the whole file: the favicon service keeps the fetch it was
// built with, and the service is cached per env across tests.
const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        return pages[url]?.() ?? new Response('missing', { status: 404 });
    });

afterAll(() => {
    fetchSpy.mockRestore();
});

const site = (feedId: number) => `https://icon-${feedId}.example.test`;

const insertSubscribedFeed = (feedId: number, userId: number) => {
    const now = Date.now();
    return Effect.runPromise(
        d1.batch([
            {
                sql: `INSERT INTO users (
                        id, webauthn_user_handle, username, email,
                        display_name, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, 'Icon user', ?, ?)`,
                bindings: [
                    userId,
                    new Uint8Array(32).fill(userId % 255),
                    `icon-${userId}`,
                    `icon-${userId}@example.test`,
                    now,
                    now,
                ],
            },
            {
                sql: `INSERT INTO feeds (
                        id, name, feed_url, site_url, next_refresh_at,
                        created_at, updated_at
                    ) VALUES (?, 'Icon feed', ?, ?, ?, ?, ?)`,
                bindings: [
                    feedId,
                    `${site(feedId)}/feed.xml`,
                    `${site(feedId)}/`,
                    now + 3_600_000,
                    now,
                    now,
                ],
            },
            {
                sql: `INSERT INTO subscription_categories (
                        id, user_id, name, created_at, updated_at
                    ) VALUES (?, ?, 'Icons', ?, ?)`,
                bindings: [userId, userId, now, now],
            },
            {
                sql: `INSERT INTO feed_subscriptions (
                        user_id, feed_id, category_id, created_at, updated_at
                    ) VALUES (?, ?, ?, ?, ?)`,
                bindings: [userId, feedId, userId, now, now],
            },
        ]),
    );
};

const faviconRow = (feedId: number) =>
    Effect.runPromise(
        d1.first<{
            favicon_url: string | null;
            favicon_asset_hash: string | null;
            favicon_updated_at: number | null;
        }>({
            sql: `SELECT favicon_url, favicon_asset_hash, favicon_updated_at
                FROM feeds WHERE id = ?`,
            bindings: [feedId],
        }),
    );

describe('favicon refresh workflow', () => {
    it('starts an instance from the cron and stores the favicon', async () => {
        const feedId = 970_001;
        pages = {
            [`${site(feedId)}/`]: () =>
                new Response('<link rel="icon" href="/icon.svg">', {
                    headers: { 'content-type': 'text/html' },
                }),
            [`${site(feedId)}/icon.svg`]: () =>
                new Response(svg, {
                    headers: { 'content-type': 'image/svg+xml' },
                }),
        };
        await insertSubscribedFeed(feedId, 971_001);

        await using instance = await introspectWorkflowInstance(
            env.FAVICON_REFRESH_WORKFLOW,
            scheduledFaviconId({ feedId, since: null }),
        );
        await handleFaviconCron(env);
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toBe('refreshed');
        await expect(faviconRow(feedId)).resolves.toMatchObject({
            favicon_url: `${site(feedId)}/icon.svg`,
            favicon_asset_hash: expect.stringMatching(/^[a-f0-9]{64}$/u),
        });
    });

    it('postpones a favicon whose every attempt failed', async () => {
        const feedId = 970_101;
        // A 503 is retryable, so every attempt fails.
        pages = {
            [`${site(feedId)}/`]: () => new Response('down', { status: 503 }),
        };
        await insertSubscribedFeed(feedId, 971_101);
        const id = scheduledFaviconId({ feedId, since: null });

        await using instance = await introspectWorkflowInstance(
            env.FAVICON_REFRESH_WORKFLOW,
            id,
        );
        await instance.modify(async (m) => {
            await m.disableRetryDelays();
        });
        const startedAt = Date.now();
        await env.FAVICON_REFRESH_WORKFLOW.create({
            id,
            params: { feedId, since: null },
        });
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toBe('failed');
        const row = await faviconRow(feedId);
        expect(row?.favicon_url).toBeNull();
        // Counted as checked long ago, so the cron retries it in a day.
        expect(row?.favicon_updated_at).toBeGreaterThanOrEqual(
            startedAt - FAVICON_STALE_AFTER_MS + FAVICON_RETRY_AFTER_MS,
        );
        expect(row?.favicon_updated_at).toBeLessThanOrEqual(
            Date.now() - FAVICON_STALE_AFTER_MS + FAVICON_RETRY_AFTER_MS,
        );
        const attempts = fetchSpy.mock.calls.filter(([input]) =>
            String(input instanceof Request ? input.url : input).startsWith(
                site(feedId),
            ),
        );
        expect(attempts.length).toBeGreaterThanOrEqual(6);
    });
});
