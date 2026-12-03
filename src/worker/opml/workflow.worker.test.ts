import { env, introspectWorkflowInstance } from 'cloudflare:test';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { d1 } from '../test/d1';
import { buildService } from '../test/services';
import { OpmlRepository } from './repository';
import { opmlWorkflowId } from './service';

const repository = buildService(OpmlRepository.make);
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

const rss = (title: string) =>
    new Response(
        `<?xml version="1.0"?><rss version="2.0"><channel><title>${title}</title><link>https://site.example.test/</link><item><title>Hello</title><link>https://site.example.test/hello</link><guid>hello-1</guid></item></channel></rss>`,
        { status: 200, headers: { 'content-type': 'application/rss+xml' } },
    );

/** Serves `responses` by URL instead of the network. */
const serveFeeds = (responses: Record<string, () => Response>) =>
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
        const url = input instanceof Request ? input.url : String(input);
        return responses[url]?.() ?? new Response('missing', { status: 404 });
    });

const createImport = async (
    id: number,
    userId: number,
    feedUrls: readonly string[],
) => {
    const now = Date.now();
    await run(
        d1.run({
            sql: `INSERT INTO users (
                    id, webauthn_user_handle, username, email, display_name,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            bindings: [
                userId,
                new Uint8Array(32).fill(userId % 255 || 1),
                `workflow-user-${userId}`,
                `workflow-user-${userId}@example.test`,
                'Workflow User',
                now,
                now,
            ],
        }),
    );
    await run(
        repository.createImport({
            id,
            userId,
            filename: null,
            maxAttempts: 5,
            items: feedUrls.map((feedUrl, position) => ({
                id: id + position + 1,
                position,
                title: null,
                customTitle: null,
                feedUrl,
                normalizedFeedUrl: feedUrl,
                siteUrl: null,
                categoryPath: ['Imported'],
            })),
        }),
    );
};

afterEach(() => {
    vi.restoreAllMocks();
});

describe('OPML import workflow', () => {
    it('imports each feed in its own step and completes the import', async () => {
        const importId = 760_000;
        const userId = 760_100;
        serveFeeds({
            'https://good.example.test/rss': () => rss('Good feed'),
            'https://gone.example.test/rss': () =>
                new Response('gone', { status: 410 }),
        });
        await createImport(importId, userId, [
            'https://good.example.test/rss',
            'https://gone.example.test/rss',
        ]);

        await using instance = await introspectWorkflowInstance(
            env.OPML_IMPORT_WORKFLOW,
            opmlWorkflowId(importId),
        );
        await env.OPML_IMPORT_WORKFLOW.create({
            id: opmlWorkflowId(importId),
            params: { importId },
        });
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toEqual({
            succeeded: 1,
            skipped: 0,
            failed: 1,
        });
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({
            state: 'completed',
            succeededItems: 1,
            failedItems: 1,
            errors: [
                {
                    feedUrl: 'https://gone.example.test/rss',
                    errorClass: 'FeedHttpError',
                },
            ],
        });
        await expect(
            run(
                d1.first({
                    sql: `SELECT f.name, COUNT(e.id) AS entries
                        FROM feed_subscriptions s
                        JOIN feeds f ON f.id = s.feed_id
                        LEFT JOIN entries e ON e.feed_id = f.id
                        WHERE s.user_id = ? GROUP BY f.id`,
                    bindings: [userId],
                }),
            ),
        ).resolves.toEqual({ name: 'Good feed', entries: 1 });
    });

    it('retries a failing feed, then gives up on it without failing the import', async () => {
        const importId = 770_000;
        const userId = 770_100;
        const itemId = importId + 1;
        serveFeeds({});
        await createImport(importId, userId, ['https://down.example.test/rss']);

        await using instance = await introspectWorkflowInstance(
            env.OPML_IMPORT_WORKFLOW,
            opmlWorkflowId(importId),
        );
        await instance.modify(async (m) => {
            await m.disableRetryDelays();
            await m.mockStepError(
                { name: `import item ${itemId}` },
                new Error('D1 unavailable'),
            );
        });
        await env.OPML_IMPORT_WORKFLOW.create({
            id: opmlWorkflowId(importId),
            params: { importId },
        });
        await instance.waitForStatus('complete');

        await expect(instance.getOutput()).resolves.toEqual({
            succeeded: 0,
            skipped: 0,
            failed: 1,
        });
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({
            state: 'completed',
            failedItems: 1,
            errors: [{ errorClass: 'Error' }],
        });
    });
});
