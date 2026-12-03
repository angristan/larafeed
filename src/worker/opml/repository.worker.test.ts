import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { d1 } from '../test/d1';
import { atTime, buildService } from '../test/services';
import { OpmlRepository, type StartedItem } from './repository';

const repository = buildService(OpmlRepository.make);
const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);
const at = <A>(now: number, effect: Effect.Effect<A, unknown>) =>
    run(atTime(now)(effect));
const handle = (value: number) => new Uint8Array(32).fill(value % 255 || 1);

const insertUser = (id: number, now: number) =>
    run(
        d1.run({
            sql: `INSERT INTO users (
                    id, webauthn_user_handle, username, email, display_name,
                    created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            bindings: [
                id,
                handle(id),
                `opml-user-${id}`,
                `opml-user-${id}@example.test`,
                `OPML User ${id}`,
                now,
                now,
            ],
        }),
    );

const scalar = (sql: string, bindings: readonly unknown[] = []) =>
    run(d1.first<number>({ sql, bindings }, 'value'));

const first = <T>(sql: string, bindings: readonly unknown[] = []) =>
    run(d1.first<T>({ sql, bindings }));

/** Creates a started import of one feed per URL, items numbered from `id`. */
const startedImport = async (input: {
    readonly id: number;
    readonly userId: number;
    readonly now: number;
    readonly feedUrls: readonly string[];
    readonly maxAttempts?: number;
}) => {
    await at(
        input.now,
        repository.createImport({
            id: input.id,
            userId: input.userId,
            filename: 'subscriptions.opml',
            maxAttempts: input.maxAttempts ?? 3,
            items: input.feedUrls.map((feedUrl, position) => ({
                id: input.id + position + 1,
                position,
                title: `Feed ${position}`,
                customTitle: position === 0 ? 'My Example' : null,
                feedUrl,
                normalizedFeedUrl: feedUrl,
                siteUrl: null,
                categoryPath: ['Tech', 'Web'],
            })),
        }),
    );
    return at(input.now, repository.startImport(input.id));
};

const startItem = async (itemId: number, now: number) => {
    const item = await at(now, repository.startItem(itemId));
    if (item === null) throw new Error(`Expected item ${itemId} to start`);
    return item;
};

const complete = (
    item: StartedItem,
    ids: { readonly categoryId: number; readonly historyId: number },
    completedAt: number,
    entries: readonly unknown[] = [],
) =>
    run(
        repository.completeItem({
            item,
            ...ids,
            etag: '"opml-etag"',
            lastModified: 'Sat, 18 Jul 2026 10:00:00 GMT',
            httpStatus: 200,
            durationMs: 25,
            entries: entries as never,
            nextRefreshAt: completedAt + 15 * 60_000,
            feedUrl: item.normalizedFeedUrl,
            feedName: 'Example feed',
            categoryName: 'Tech / Web',
            siteUrl: 'https://opml-workerd.example.test/',
            faviconUrl: 'https://opml-workerd.example.test/favicon.ico',
            completedAt,
        }),
    );

const entry = (now: number) => ({
    deduplicationKey: handle(91),
    sourceId: 'opml-entry',
    title: 'Initial OPML post',
    url: 'https://opml-workerd.example.test/post',
    author: 'Author',
    publishedAt: now,
    sourceUpdatedAt: now,
    updateMask: {
        title: true,
        url: true,
        author: true,
        publishedAt: true,
        sourceUpdatedAt: true,
        content: true,
    },
    content: {
        type: 'stored' as const,
        html: '<p>Initial OPML content</p>',
        hash: handle(92),
    },
    filteredUserIds: [],
});

describe('OPML D1 repository', () => {
    it('subscribes the user and stores the first refresh in one batch', async () => {
        const now = 2_200_000_000_000;
        const userId = 710_001;
        const importId = 711_001;
        await insertUser(userId, now);

        const created = await at(
            now,
            repository.createImport({
                id: importId,
                userId,
                filename: 'subscriptions.opml',
                maxAttempts: 3,
                items: [
                    {
                        id: importId + 1,
                        position: 0,
                        title: 'Example feed',
                        customTitle: 'My Example',
                        feedUrl: 'https://opml-workerd.example.test/rss',
                        normalizedFeedUrl:
                            'https://opml-workerd.example.test/rss',
                        siteUrl: 'https://opml-workerd.example.test/',
                        categoryPath: ['Tech', 'Web'],
                    },
                ],
            }),
        );
        expect(created).toMatchObject({ state: 'pending', totalItems: 1 });
        await expect(
            at(now, repository.startImport(importId)),
        ).resolves.toEqual([importId + 1]);
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({ state: 'processing', startedAt: now });

        const item = await startItem(importId + 1, now);
        expect(item).toMatchObject({
            importId,
            userId,
            attemptCount: 1,
            customTitle: 'My Example',
            categoryPath: ['Tech', 'Web'],
        });
        await expect(
            complete(
                item,
                { categoryId: 716_001, historyId: 717_001 },
                now + 1,
                [entry(now)],
            ),
        ).resolves.toEqual({ state: 'succeeded' });

        const feedId = await scalar(
            'SELECT id AS value FROM feeds WHERE feed_url = ?',
            [item.normalizedFeedUrl],
        );
        expect(feedId).toBe(1);
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({
            state: 'completed',
            succeededItems: 1,
            completedAt: now + 1,
        });
        await expect(
            first(
                `SELECT custom_feed_name FROM feed_subscriptions
                 WHERE user_id = ? AND feed_id = ?`,
                [userId, feedId],
            ),
        ).resolves.toEqual({ custom_feed_name: 'My Example' });
        await expect(
            first(
                `SELECT e.title, content.content_html,
                    history.entries_created AS history_entries
                 FROM entries e
                 JOIN entry_contents content ON content.entry_id = e.id
                 JOIN feed_refreshes history ON history.feed_id = e.feed_id
                 WHERE e.feed_id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            title: 'Initial OPML post',
            content_html: '<p>Initial OPML content</p>',
            history_entries: 1,
        });
        await expect(
            first(
                `SELECT (SELECT COUNT(*) FROM jobs) AS jobs,
                    (SELECT COUNT(*) FROM outbox_messages) AS outbox`,
            ),
        ).resolves.toEqual({ jobs: 0, outbox: 0 });
        // A replayed step finds the item done and changes nothing.
        await expect(
            at(now + 2, repository.startItem(importId + 1)),
        ).resolves.toBeNull();
    });

    it('ignores an attempt that finishes after the workflow gave up', async () => {
        const now = 2_200_000_100_000;
        const userId = 720_001;
        const importId = 721_000;
        await insertUser(userId, now);
        const [itemId] = await startedImport({
            id: importId,
            userId,
            now,
            feedUrls: ['https://late.example.test/rss'],
        });
        const item = await startItem(itemId ?? 0, now);

        // The step timed out, but its attempt kept running.
        await at(
            now + 1,
            repository.giveUpItem({
                importId,
                itemId: item.itemId,
                errorClass: 'Error',
            }),
        );
        await expect(
            complete(
                item,
                { categoryId: 722_001, historyId: 723_001 },
                now + 2,
            ),
        ).resolves.toBeNull();

        await expect(
            first(
                `SELECT
                    (SELECT COUNT(*) FROM feed_subscriptions WHERE user_id = ?) AS subscriptions,
                    (SELECT COUNT(*) FROM feeds WHERE feed_url = ?) AS feeds`,
                [userId, 'https://late.example.test/rss'],
            ),
        ).resolves.toEqual({ subscriptions: 0, feeds: 0 });
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({ state: 'completed', failedItems: 1 });
    });

    it('skips a feed the user already follows without a second refresh', async () => {
        const now = 2_200_000_200_000;
        const userId = 730_001;
        const feedUrl = 'https://shared.example.test/rss';
        await insertUser(userId, now);

        const [firstItem] = await startedImport({
            id: 731_000,
            userId,
            now,
            feedUrls: [feedUrl],
        });
        await complete(
            await startItem(firstItem ?? 0, now),
            { categoryId: 732_001, historyId: 733_001 },
            now,
            [entry(now)],
        );

        const [secondItem] = await startedImport({
            id: 734_000,
            userId,
            now: now + 1,
            feedUrls: [feedUrl],
        });
        await expect(
            complete(
                await startItem(secondItem ?? 0, now + 1),
                { categoryId: 732_002, historyId: 733_002 },
                now + 1,
                [entry(now)],
            ),
        ).resolves.toEqual({ state: 'skipped' });
        await expect(
            run(repository.getImport(userId, 734_000)),
        ).resolves.toMatchObject({ state: 'completed', skippedItems: 1 });
        await expect(
            first(
                `SELECT (SELECT COUNT(*) FROM feed_refreshes WHERE feed_id = f.id) AS refreshes,
                    (SELECT COUNT(*) FROM entries WHERE feed_id = f.id) AS entries
                 FROM feeds f WHERE f.feed_url = ?`,
                [feedUrl],
            ),
        ).resolves.toEqual({ refreshes: 1, entries: 1 });
    });

    it('keeps a retried item open until a terminal failure completes it', async () => {
        const now = 2_200_000_300_000;
        const userId = 740_001;
        const importId = 741_000;
        await insertUser(userId, now);
        const [failing, other] = await startedImport({
            id: importId,
            userId,
            now,
            maxAttempts: 2,
            feedUrls: [
                'https://flaky.example.test/rss',
                'https://other.example.test/rss',
            ],
        });
        const itemId = failing ?? 0;

        await expect(
            at(
                now,
                repository.recordFailure({
                    item: await startItem(itemId, now),
                    terminal: false,
                    errorClass: 'FeedNetworkError',
                    errorMessage: 'connection reset',
                }),
            ),
        ).resolves.toBe(true);
        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({
            state: 'processing',
            failedItems: 0,
            errors: [],
        });

        const retried = await startItem(itemId, now + 1);
        expect(retried.attemptCount).toBe(2);
        // A replayed step can start once more than max_attempts allows.
        await expect(
            at(now + 1, repository.startItem(itemId)),
        ).resolves.toMatchObject({ attemptCount: 2 });
        await at(
            now + 2,
            repository.recordFailure({
                item: retried,
                terminal: true,
                errorClass: 'FeedHttpError',
                errorMessage: 'HTTP 503',
            }),
        );
        await at(
            now + 3,
            repository.giveUpItem({
                importId,
                itemId: other ?? 0,
                errorClass: 'Error',
            }),
        );

        await expect(
            run(repository.getImport(userId, importId)),
        ).resolves.toMatchObject({
            state: 'completed',
            failedItems: 2,
            errors: [
                {
                    position: 0,
                    feedUrl: 'https://flaky.example.test/rss',
                    errorClass: 'FeedHttpError',
                },
                {
                    position: 1,
                    feedUrl: 'https://other.example.test/rss',
                    errorClass: 'Error',
                },
            ],
        });
    });

    it('lists stalled processing imports and fails them', async () => {
        const now = 2_200_000_500_000;
        const userId = 780_001;
        await insertUser(userId, now);
        await startedImport({
            id: 781_000,
            userId,
            now,
            feedUrls: ['https://stalled.example.test/rss'],
        });

        await expect(
            at(now, repository.stalledImports(now, 10)),
        ).resolves.not.toContain(781_000);
        await expect(
            at(now + 1, repository.stalledImports(now + 1, 10)),
        ).resolves.toContain(781_000);
        await at(
            now + 1,
            repository.failImport(781_000, 'workflow_errored', 'stopped'),
        );
        await expect(
            run(repository.getImport(userId, 781_000)),
        ).resolves.toMatchObject({ state: 'failed' });
        await expect(
            at(now + 2, repository.stalledImports(now + 2, 10)),
        ).resolves.not.toContain(781_000);
    });

    it('fails imports whose workflow never started, for their owner only', async () => {
        const now = 2_200_000_400_000;
        const userId = 750_001;
        await insertUser(userId, now);
        await insertUser(750_002, now);
        await at(
            now,
            repository.createImport({
                id: 751_000,
                userId,
                filename: null,
                maxAttempts: 3,
                items: [
                    {
                        id: 751_001,
                        position: 0,
                        title: null,
                        customTitle: null,
                        feedUrl: 'https://never.example.test/rss',
                        normalizedFeedUrl: 'https://never.example.test/rss',
                        siteUrl: null,
                        categoryPath: [],
                    },
                ],
            }),
        );

        await expect(
            at(now + 1, repository.failUnstartedImports(now, 10)),
        ).resolves.toBe(0);
        await expect(
            at(now + 1, repository.failUnstartedImports(now + 1, 10)),
        ).resolves.toBe(1);
        await expect(
            run(repository.getImport(userId, 751_000)),
        ).resolves.toMatchObject({ state: 'failed' });
        await expect(
            run(repository.getImport(750_002, 751_000)),
        ).resolves.toBeNull();
        // A workflow that starts late does nothing for a failed import.
        await expect(
            at(now + 2, repository.startImport(751_000)),
        ).resolves.toEqual([]);
        await expect(
            at(now + 2, repository.startItem(751_001)),
        ).resolves.toBeNull();
    });
});
