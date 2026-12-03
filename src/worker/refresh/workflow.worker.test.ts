import { env, introspectWorkflowInstance } from 'cloudflare:test';
import { Effect } from 'effect';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { d1 } from '../test/d1';
import { handleRefreshCron } from './handlers';
import { startRefreshes } from './runtime';
import { scheduledRefreshId } from './service';

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

const rss = (title: string) =>
    new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>https://site.example.test/</link><item><title>Hello</title><link>https://site.example.test/hello</link><guid>hello-1</guid></item></channel></rss>`,
        { status: 200, headers: { 'content-type': 'application/rss+xml' } },
    );

let feeds: Record<string, () => Response> = {};
// One spy for the whole file: the feed service keeps the fetch it was built
// with, and the service is cached per env across tests.
const fetchSpy = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        return feeds[url]?.() ?? new Response('missing', { status: 404 });
    });

afterAll(() => {
    fetchSpy.mockRestore();
});

const feedUrl = (id: number) => `https://refresh-${id}.example.test/feed.xml`;

const insertFeed = (id: number, nextRefreshAt: number) =>
    run(
        d1.run({
            sql: `INSERT INTO feeds (
                    id, name, feed_url, next_refresh_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)`,
            bindings: [
                id,
                `Feed ${id}`,
                feedUrl(id),
                nextRefreshAt,
                nextRefreshAt,
                nextRefreshAt,
            ],
        }),
    );

const feedState = (id: number) =>
    run(
        d1.first({
            sql: `SELECT f.name, f.next_refresh_at AS nextRefreshAt,
                    f.consecutive_failures AS failures,
                    (SELECT COUNT(*) FROM entries e WHERE e.feed_id = f.id) AS entries,
                    (SELECT COUNT(*) FROM feed_refreshes r WHERE r.feed_id = f.id) AS refreshes
                FROM feeds f WHERE f.id = ?`,
            bindings: [id],
        }),
    );

const cron = () =>
    handleRefreshCron(
        {
            scheduledTime: Date.now(),
            cron: '*/5 * * * *',
            noRetry: vi.fn(),
        } as unknown as ScheduledController,
        env,
    );

describe('feed refresh workflow', () => {
    it('starts one instance per due feed from the cron and stores the refresh', async () => {
        const feedId = 820_001;
        const slot = Date.now() - 60_000;
        feeds = { [feedUrl(feedId)]: () => rss('Fresh title') };
        await insertFeed(feedId, slot);
        // Not due: the cron leaves it alone.
        await insertFeed(820_002, Date.now() + 3_600_000);

        const id = scheduledRefreshId(
            { id: feedId, nextRefreshAt: slot },
            Date.now(),
        );
        await using instance = await introspectWorkflowInstance(
            env.FEED_REFRESH_WORKFLOW,
            id,
        );
        await cron();
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toBe('succeeded');
        const state = await feedState(feedId);
        expect(state).toMatchObject({
            name: 'Fresh title',
            entries: 1,
            refreshes: 1,
        });
        expect(state?.nextRefreshAt).toBeGreaterThan(Date.now());
        await expect(feedState(820_002)).resolves.toMatchObject({
            refreshes: 0,
        });
    });

    it('stores a refresh once when two instances target the same slot', async () => {
        const feedId = 820_201;
        const slot = Date.now() - 60_000;
        feeds = { [feedUrl(feedId)]: () => rss('Raced feed') };
        await insertFeed(feedId, slot);

        await using first = await introspectWorkflowInstance(
            env.FEED_REFRESH_WORKFLOW,
            'refresh-race-a',
        );
        await using second = await introspectWorkflowInstance(
            env.FEED_REFRESH_WORKFLOW,
            'refresh-race-b',
        );
        await run(
            startRefreshes(env.FEED_REFRESH_WORKFLOW)([
                { id: 'refresh-race-a', target: { feedId, slot } },
                { id: 'refresh-race-b', target: { feedId, slot } },
            ]),
        );
        await first.waitForStatus('complete');
        await second.waitForStatus('complete');

        const outcomes = [await first.getOutput(), await second.getOutput()];
        expect(outcomes.sort()).toEqual(['succeeded', 'superseded']);
        await expect(feedState(feedId)).resolves.toMatchObject({
            entries: 1,
            refreshes: 1,
        });
    });

    it('records a failed fetch with a backoff instead of retrying the step', async () => {
        const feedId = 820_301;
        const slot = Date.now() - 60_000;
        feeds = {
            [feedUrl(feedId)]: () => new Response('broken', { status: 500 }),
        };
        fetchSpy.mockClear();
        await insertFeed(feedId, slot);

        await using instance = await introspectWorkflowInstance(
            env.FEED_REFRESH_WORKFLOW,
            'refresh-failing',
        );
        await run(
            startRefreshes(env.FEED_REFRESH_WORKFLOW)([
                { id: 'refresh-failing', target: { feedId, slot } },
            ]),
        );
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toBe('failed');
        const state = await feedState(feedId);
        expect(state).toMatchObject({ failures: 1, entries: 0, refreshes: 1 });
        // The first backoff step is one hour.
        expect(state?.nextRefreshAt).toBeGreaterThanOrEqual(slot + 60 * 60_000);
        expect(
            fetchSpy.mock.calls.filter(([input]) =>
                String(input instanceof Request ? input.url : input).startsWith(
                    feedUrl(feedId),
                ),
            ),
        ).toHaveLength(1);
    });
});
