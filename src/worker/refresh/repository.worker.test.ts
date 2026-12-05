import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { Compat } from '../compat/repository';
import { Reader } from '../reader/service';
import { SubscriptionRepository } from '../subscriptions/repository';
import { d1 } from '../test/d1';
import { atTime, buildService } from '../test/services';
import { RefreshRepository } from './repository';
import { Refresh } from './service';
import {
    type CommitRefreshInput,
    DEFAULT_REFRESH_INTERVAL_MS,
    GONE_AFTER_NOT_FOUND_REFRESHES,
    type RecordRefreshFailureInput,
    type RefreshTarget,
} from './types';

type Promised<S> = {
    readonly [K in keyof S]: S[K] extends (
        ...args: infer P
    ) => Effect.Effect<infer A, infer _E>
        ? (...args: P) => Promise<A>
        : never;
};

/** Exposes each service method as a Promise, run at `now` when given. */
const promised = <S extends object>(service: S, now?: number): Promised<S> =>
    Object.fromEntries(
        Object.entries(service).map(([name, method]) => [
            name,
            (...args: unknown[]) => {
                const effect = method(...args);
                return Effect.runPromise(
                    now === undefined ? effect : atTime(now)(effect),
                );
            },
        ]),
    ) as Promised<S>;

const refreshRepository = buildService(RefreshRepository.make);
const repository = promised(refreshRepository);
const reader = buildService(Reader.make({ proxyImages: true }));
const bytes = (value: number, length = 32) =>
    new Uint8Array(length).fill(value % 255 || 1);
const allEntryFields = {
    title: true,
    url: true,
    author: true,
    publishedAt: true,
    sourceUpdatedAt: true,
    content: true,
} as const;

const run = <A>(effect: Effect.Effect<A, unknown>) => Effect.runPromise(effect);

const insertFeed = (id: number, now: number, nextRefreshAt = now) =>
    run(
        d1.run({
            sql: `INSERT INTO feeds (
                    id, name, feed_url, next_refresh_at, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?)`,
            bindings: [
                id,
                `Refresh feed ${id}`,
                `https://jobs-${id}.example.test/feed.xml`,
                nextRefreshAt,
                now,
                now,
            ],
        }),
    );

const first = <T>(sql: string, bindings: readonly unknown[] = []) =>
    run(d1.first<T>({ sql, bindings }));

const scalar = (sql: string, bindings: readonly unknown[] = []) =>
    run(d1.first<number>({ sql, bindings }, 'value'));

/** A refresh planned for the feed's current slot. */
const targetOf = async (feedId: number): Promise<RefreshTarget> => {
    const slot = await scalar(
        'SELECT next_refresh_at AS value FROM feeds WHERE id = ?',
        [feedId],
    );
    if (slot === null) throw new Error(`Feed ${feedId} is missing`);
    return { feedId, slot };
};

const commitApplied = async (input: CommitRefreshInput) => {
    await expect(repository.commitRefresh(input)).resolves.toBe('committed');
};

const recordApplied = async (input: RecordRefreshFailureInput) => {
    await expect(repository.recordRefreshFailure(input)).resolves.toBe(
        'recorded',
    );
};

/** Everything a refresh of the feed writes, to check a refresh wrote nothing. */
const refreshState = async (feedId: number) => ({
    feed: await first(
        `SELECT next_refresh_at, etag, name, consecutive_failures,
            consecutive_unchanged_refreshes, last_attempt_at,
            last_successful_refresh_at, last_failed_refresh_at,
            last_error_class, updated_at
         FROM feeds WHERE id = ?`,
        [feedId],
    ),
    entries: await run(
        d1.all({
            sql: `SELECT e.id, e.title, e.updated_at, hex(ec.content_hash) AS hash
                  FROM entries e
                  LEFT JOIN entry_contents ec ON ec.entry_id = e.id
                  WHERE e.feed_id = ? ORDER BY e.id`,
            bindings: [feedId],
        }),
    ).then((result) => result.results),
    history: await run(
        d1.all({
            sql: `SELECT id, was_successful FROM feed_refreshes
                  WHERE feed_id = ? ORDER BY id`,
            bindings: [feedId],
        }),
    ).then((result) => result.results),
    daily: await run(
        d1.all({
            sql: `SELECT day_start, attempts_count, successes_count,
                    failures_count, entries_created_count
                  FROM chart_daily_refreshes WHERE feed_id = ?
                  ORDER BY day_start`,
            bindings: [feedId],
        }),
    ).then((result) => result.results),
});

/** A successful refresh with one entry, for the slot guard tests. */
const success = (
    target: RefreshTarget,
    historyId: number,
    completedAt: number,
    title: string,
): CommitRefreshInput => ({
    target,
    subscriptionFilterRevisions: [],
    historyId,
    completedAt,
    etag: `etag-${historyId}`,
    lastModified: null,
    nextRefreshAt: null,
    httpStatus: 200,
    durationMs: 1,
    notModified: false,
    feedName: title,
    entries: [
        {
            deduplicationKey: bytes(historyId),
            sourceId: `entry-${historyId}`,
            title,
            url: null,
            author: null,
            publishedAt: completedAt,
            sourceUpdatedAt: null,
            updateMask: allEntryFields,
            filteredUserIds: [],
            content: {
                type: 'stored',
                html: `<p>${title}</p>`,
                hash: bytes(historyId + 1),
            },
        },
    ],
});

const failure = (
    target: RefreshTarget,
    historyId: number,
    failedAt: number,
): RecordRefreshFailureInput => ({
    target,
    historyId,
    failedAt,
    errorClass: 'FeedHttpError',
    errorMessage: 'Feed returned HTTP 503',
    httpStatus: 503,
    durationMs: 1,
    retryAfterAt: null,
});

describe('feed refresh repository', () => {
    it('lists due feeds oldest first, gone feeds included', async () => {
        // Slots far below every other test's, so no other feed is due.
        const now = 2_100_000_350_000;
        await insertFeed(313_001, now, 20);
        await insertFeed(313_002, now, 10);
        await insertFeed(313_003, now, 30);
        await run(
            d1.run({
                sql: 'UPDATE feeds SET is_gone = 1 WHERE id = ?',
                bindings: [313_001],
            }),
        );

        await expect(repository.listDueFeeds(25, 100)).resolves.toEqual([
            { id: 313_002, nextRefreshAt: 10 },
            { id: 313_001, nextRefreshAt: 20 },
        ]);
        await expect(repository.listDueFeeds(25, 1)).resolves.toEqual([
            { id: 313_002, nextRefreshAt: 10 },
        ]);
    });

    it("reads a feed's current slot and last success", async () => {
        const now = 2_100_000_400_000;
        const feedId = 313_501;
        await insertFeed(feedId, now, now + 5_000);

        await expect(repository.currentSlot(feedId)).resolves.toEqual({
            slot: now + 5_000,
            lastSuccessfulRefreshAt: null,
        });
        await repository.commitRefresh(
            success(await targetOf(feedId), 313_510, now + 1, 'First'),
        );
        await expect(repository.currentSlot(feedId)).resolves.toEqual({
            slot: now + 1 + DEFAULT_REFRESH_INTERVAL_MS,
            lastSuccessfulRefreshAt: now + 1,
        });
        await expect(repository.currentSlot(313_599)).resolves.toBeNull();
    });

    it('loads the refresh input only while the feed is at the slot', async () => {
        const now = 2_100_000_420_000;
        const feedId = 313_601;
        await insertFeed(feedId, now);
        await run(
            d1.run({
                sql: 'UPDATE feeds SET etag = ?, site_url = ? WHERE id = ?',
                bindings: [
                    'stored-etag',
                    'https://jobs-313601.example.test/',
                    feedId,
                ],
            }),
        );
        const target = await targetOf(feedId);

        await expect(repository.loadFeedInput(target)).resolves.toEqual({
            feedId,
            slot: now,
            feedUrl: 'https://jobs-313601.example.test/feed.xml',
            siteUrl: 'https://jobs-313601.example.test/',
            etag: 'stored-etag',
            lastModified: null,
            subscriptionFilters: [],
        });
        await expect(
            repository.loadFeedInput({ feedId, slot: now - 1 }),
        ).resolves.toBeNull();

        await repository.commitRefresh(success(target, 313_610, now + 1, 'A'));
        await expect(repository.loadFeedInput(target)).resolves.toBeNull();
        await expect(
            repository.loadFeedInput(await targetOf(feedId)),
        ).resolves.toMatchObject({ feedId, etag: 'etag-313610' });
    });

    it('stores a refresh that runs twice for the same slot once', async () => {
        const now = 2_100_000_440_000;
        const feedId = 313_701;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);

        await expect(
            repository.commitRefresh(success(target, 313_710, now + 1, 'Once')),
        ).resolves.toBe('committed');
        const committed = await refreshState(feedId);
        expect(committed.entries).toHaveLength(1);
        expect(committed.history).toEqual([{ id: 313_710, was_successful: 1 }]);

        // The same refresh again, as a retried workflow step would run it,
        // with results that differ so that any write would show.
        await expect(
            repository.commitRefresh(
                success(target, 313_720, now + 2, 'Twice'),
            ),
        ).resolves.toBe('stale');
        await expect(
            repository.recordRefreshFailure(failure(target, 313_730, now + 3)),
        ).resolves.toBe('superseded');
        await expect(refreshState(feedId)).resolves.toEqual(committed);
    });

    it('counts a refresh replayed with the same history ID once', async () => {
        const now = 2_100_000_445_000;
        const feedId = 313_741;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);

        await commitApplied(success(target, 313_745, now + 1, 'Once'));
        const committed = await refreshState(feedId);
        expect(committed.daily).toMatchObject([{ attempts_count: 1 }]);

        // The history row already exists, so only the insert's guard keeps
        // the daily counters from adding it again.
        await expect(
            repository.commitRefresh(success(target, 313_745, now + 2, 'Once')),
        ).resolves.toBe('stale');
        await expect(refreshState(feedId)).resolves.toEqual(committed);
    });

    it('moves the feed off the slot even when the next refresh falls on it', async () => {
        const now = 2_100_000_450_000;
        const feedId = 313_751;
        // A manual refresh targets a slot in the future, and the publisher
        // asks for the next refresh at exactly that time.
        await insertFeed(feedId, now, now + 60_000);
        const target = await targetOf(feedId);

        await commitApplied({
            ...success(target, 313_760, now, 'Once'),
            nextRefreshAt: target.slot,
        });
        const committed = await refreshState(feedId);
        expect(committed.feed).not.toMatchObject({
            next_refresh_at: target.slot,
        });

        await expect(
            repository.commitRefresh(
                success(target, 313_770, now + 1, 'Twice'),
            ),
        ).resolves.toBe('stale');
        await expect(refreshState(feedId)).resolves.toEqual(committed);
    });

    it('stores nothing for a commit whose slot another refresh took', async () => {
        const now = 2_100_000_460_000;
        const feedId = 313_801;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);

        // A failure of another refresh of the same slot moved the feed on.
        await expect(
            repository.recordRefreshFailure(failure(target, 313_810, now + 1)),
        ).resolves.toBe('recorded');
        const failed = await refreshState(feedId);
        expect(failed.feed).toMatchObject({ consecutive_failures: 1 });

        await expect(
            repository.commitRefresh(success(target, 313_820, now + 2, 'Late')),
        ).resolves.toBe('stale');
        await expect(refreshState(feedId)).resolves.toEqual(failed);
    });

    it('stores nothing for a failure whose slot another refresh took', async () => {
        const now = 2_100_000_480_000;
        const feedId = 313_901;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);

        await expect(
            repository.commitRefresh(success(target, 313_910, now + 1, 'Won')),
        ).resolves.toBe('committed');
        const committed = await refreshState(feedId);

        await expect(
            repository.recordRefreshFailure(failure(target, 313_920, now + 2)),
        ).resolves.toBe('superseded');
        await expect(refreshState(feedId)).resolves.toEqual(committed);
    });

    it('adapts successful schedules from created entries and hints', async () => {
        const now = 2_100_000_450_000;
        const feedId = 314_001;
        let sequence = 314_100;
        await insertFeed(feedId, now);

        const commit = async (input: {
            readonly completedAt: number;
            readonly entries?: readonly {
                readonly key: number;
                readonly sourceId: string;
            }[];
            readonly publisherRefreshIntervalMs?: number | null;
            readonly notModified?: boolean;
        }) => {
            sequence += 10;
            await commitApplied({
                target: await targetOf(feedId),
                subscriptionFilterRevisions: [],
                historyId: sequence + 2,
                completedAt: input.completedAt,
                etag: null,
                lastModified: null,
                nextRefreshAt: null,
                publisherRefreshIntervalMs: input.publisherRefreshIntervalMs,
                httpStatus: input.notModified === true ? 304 : 200,
                durationMs: 1,
                notModified: input.notModified === true,
                entries: (input.entries ?? []).map((entry) => ({
                    deduplicationKey: bytes(entry.key),
                    sourceId: entry.sourceId,
                    title: entry.sourceId,
                    url: null,
                    author: null,
                    publishedAt: input.completedAt,
                    sourceUpdatedAt: null,
                    updateMask: allEntryFields,
                    content: { type: 'empty' as const },
                    filteredUserIds: [],
                })),
            });
            return first<{
                readonly consecutive_unchanged_refreshes: number;
                readonly publisher_refresh_interval_ms: number | null;
                readonly next_refresh_at: number;
            }>(
                `SELECT consecutive_unchanged_refreshes,
                    publisher_refresh_interval_ms, next_refresh_at
                 FROM feeds WHERE id = ?`,
                [feedId],
            );
        };

        for (const [index, interval] of [
            30 * 60_000,
            60 * 60_000,
            2 * 60 * 60_000,
            6 * 60 * 60_000,
            24 * 60 * 60_000,
        ].entries()) {
            const completedAt = now + index * 10;
            await expect(
                commit({ completedAt, notModified: true }),
            ).resolves.toMatchObject({
                consecutive_unchanged_refreshes: index + 1,
                next_refresh_at: completedAt + interval,
            });
        }

        const activeAt = now + 60;
        await expect(
            commit({
                completedAt: activeAt,
                entries: [{ key: 91, sourceId: 'active-entry' }],
                publisherRefreshIntervalMs: 2 * 60 * 60_000,
            }),
        ).resolves.toMatchObject({
            consecutive_unchanged_refreshes: 0,
            publisher_refresh_interval_ms: 2 * 60 * 60_000,
            next_refresh_at: activeAt + 2 * 60 * 60_000,
        });

        const duplicateAt = activeAt + 10;
        await expect(
            commit({
                completedAt: duplicateAt,
                entries: [{ key: 91, sourceId: 'active-entry' }],
            }),
        ).resolves.toMatchObject({
            consecutive_unchanged_refreshes: 1,
            publisher_refresh_interval_ms: 2 * 60 * 60_000,
            next_refresh_at: duplicateAt + 2 * 60 * 60_000,
        });

        const clearedHintAt = duplicateAt + 10;
        await expect(
            commit({
                completedAt: clearedHintAt,
                publisherRefreshIntervalMs: null,
            }),
        ).resolves.toMatchObject({
            consecutive_unchanged_refreshes: 2,
            publisher_refresh_interval_ms: null,
            next_refresh_at: clearedHintAt + 60 * 60_000,
        });
    });

    it('allocates non-reused IDs for watermarks and Fever cursors', async () => {
        const now = 2_100_000_500_000;
        const userId = 315_001;
        const categoryId = 315_002;
        const feedId = 315_003;
        await insertFeed(feedId, now);
        await run(
            d1.batch([
                {
                    sql: `INSERT INTO users (
                            id, webauthn_user_handle, username, email,
                            display_name, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        bytes(15),
                        'monotonic-reader',
                        'monotonic-reader@example.test',
                        'Monotonic Reader',
                        now,
                        now,
                    ],
                },
                {
                    sql: `INSERT INTO subscription_categories (
                            id, user_id, name, created_at, updated_at
                        ) VALUES (?, ?, 'Monotonic', ?, ?)`,
                    bindings: [categoryId, userId, now, now],
                },
                {
                    sql: `INSERT INTO feed_subscriptions (
                            user_id, feed_id, category_id, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?)`,
                    bindings: [userId, feedId, categoryId, now, now],
                },
            ]),
        );

        const commitEntry = async (
            seed: number,
            sourceId: string,
            publishedAt: number,
        ) => {
            const completedAt = now + (seed % 1_000);
            await commitApplied({
                target: await targetOf(feedId),
                subscriptionFilterRevisions: [],
                historyId: seed + 2,
                completedAt,
                etag: null,
                lastModified: null,
                nextRefreshAt: completedAt + 60_000,
                httpStatus: 200,
                durationMs: 1,
                notModified: false,
                entries: [
                    {
                        deduplicationKey: bytes(seed),
                        sourceId,
                        title: sourceId,
                        url: `https://jobs.example.test/${sourceId}`,
                        author: null,
                        publishedAt,
                        sourceUpdatedAt: null,
                        updateMask: allEntryFields,
                        filteredUserIds: [],
                        content: { type: 'empty' },
                    },
                ],
            });
            const entryId = await scalar(
                'SELECT id AS value FROM entries WHERE source_id = ?',
                [sourceId],
            );
            if (entryId === null) {
                throw new Error('Expected committed entry ID');
            }
            return entryId;
        };

        const firstEntryId = await commitEntry(315_100, 'first', now);
        await run(atTime(now)(reader.advanceReadThrough(userId, feedId)));
        const lateOldEntryId = await commitEntry(
            315_200,
            'late-old',
            now - 86_400_000,
        );
        expect(lateOldEntryId).toBeGreaterThan(firstEntryId);

        await expect(
            run(
                reader.listEntries(userId, {
                    scope: { type: 'feed', id: feedId },
                    filter: 'unread',
                    orderBy: 'published_at',
                    cursor: null,
                    pageSize: 20,
                }),
            ).then((page) => page.entries.map((entry) => entry.id)),
        ).resolves.toContain(lateOldEntryId);

        await run(
            d1.run({
                sql: 'DELETE FROM entries WHERE id = ?',
                bindings: [lateOldEntryId],
            }),
        );
        const newestEntryId = await commitEntry(315_300, 'newest', now + 1);
        expect(newestEntryId).toBeGreaterThan(lateOldEntryId);
        await expect(
            run(
                buildService(Compat.make).listFeverItems(userId, {
                    sinceId: lateOldEntryId,
                }),
            ).then((page) => page.entries.map((entry) => entry.id)),
        ).resolves.toEqual([newestEntryId]);
    });

    it('classifies 304 and stores a refresh run twice once', async () => {
        const now = 2_100_003_000_000;
        const feedId = 340_001;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);
        let processorCalls = 0;
        let generatedId = 342_000;
        const service = promised(
            Effect.runSync(
                Refresh.make({
                    start: () => Effect.succeed({ started: 0 }),
                    processor: (input) =>
                        Effect.sync(() => {
                            processorCalls += 1;
                            expect(input).toMatchObject({
                                ...target,
                                etag: null,
                                lastModified: null,
                            });
                            return {
                                type: 'not_modified',
                                etag: 'etag-304',
                                lastModified: 'Mon, 01 Jan 2024 00:00:00 GMT',
                                httpStatus: 304,
                                durationMs: 12,
                            };
                        }),
                    generateId: () => Effect.sync(() => (generatedId += 1)),
                }).pipe(
                    Effect.provideService(RefreshRepository, refreshRepository),
                ),
            ),
            now + 10,
        );

        await expect(service.refreshFeed(target)).resolves.toBe('not_modified');
        await expect(service.refreshFeed(target)).resolves.toBe('superseded');
        expect(processorCalls).toBe(1);
        await expect(
            run(
                d1.all({
                    sql: `SELECT was_successful, was_not_modified, http_status
                          FROM feed_refreshes WHERE feed_id = ?`,
                    bindings: [feedId],
                }),
            ).then((result) => result.results),
        ).resolves.toEqual([
            {
                was_successful: 1,
                was_not_modified: 1,
                http_status: 304,
            },
        ]);
        await expect(
            first(
                `SELECT etag, last_modified, consecutive_unchanged_refreshes
                 FROM feeds WHERE id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            etag: 'etag-304',
            last_modified: 'Mon, 01 Jan 2024 00:00:00 GMT',
            consecutive_unchanged_refreshes: 1,
        });
    });

    it('rolls back the complete success batch when one entry is invalid', async () => {
        const now = 2_100_004_000_000;
        const feedId = 350_001;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);

        await expect(
            repository.commitRefresh({
                target,
                subscriptionFilterRevisions: [],
                historyId: 352_001,
                completedAt: now + 1,
                etag: 'must-roll-back',
                lastModified: null,
                nextRefreshAt: now + 60_000,
                httpStatus: 200,
                durationMs: 10,
                notModified: false,
                entries: [
                    {
                        deduplicationKey: bytes(1),
                        sourceId: 'valid',
                        title: 'Valid entry',
                        url: null,
                        author: null,
                        publishedAt: now,
                        sourceUpdatedAt: null,
                        updateMask: allEntryFields,
                        filteredUserIds: [],
                        content: { type: 'empty' },
                    },
                    {
                        deduplicationKey: bytes(2, 1),
                        sourceId: 'invalid',
                        title: 'Invalid entry',
                        url: null,
                        author: null,
                        publishedAt: now,
                        sourceUpdatedAt: null,
                        updateMask: allEntryFields,
                        filteredUserIds: [],
                        content: { type: 'empty' },
                    },
                ],
            }),
        ).rejects.toThrow();

        await expect(refreshState(feedId)).resolves.toMatchObject({
            feed: { etag: null, next_refresh_at: now },
            entries: [],
            history: [],
            daily: [],
        });
        // The feed is still at the slot, so a retry of the refresh can run.
        await expect(repository.loadFeedInput(target)).resolves.not.toBeNull();
    });

    it('stores content separately and removes content for oversized metadata', async () => {
        const now = 2_100_005_000_000;
        const feedId = 360_001;
        await insertFeed(feedId, now);
        await run(
            d1.run({
                sql: `UPDATE feeds SET favicon_url = ?, favicon_is_dark = 1,
                        favicon_asset_hash = ?, favicon_updated_at = ?
                        WHERE id = ?`,
                bindings: [
                    'https://jobs.example.test/old-icon.png',
                    'e'.repeat(64),
                    now,
                    feedId,
                ],
            }),
        );

        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 362_001,
            completedAt: now + 1,
            etag: 'stored-etag',
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 20,
            notModified: false,
            feedName: 'Updated feed name',
            siteUrl: 'https://jobs.example.test/',
            faviconUrl: 'https://jobs.example.test/favicon.ico',
            entries: [
                {
                    deduplicationKey: bytes(3),
                    sourceId: 'stored',
                    title: 'Stored content',
                    url: null,
                    author: null,
                    publishedAt: now,
                    sourceUpdatedAt: null,
                    updateMask: allEntryFields,
                    filteredUserIds: [],
                    content: {
                        type: 'stored',
                        html: '<p>Small article</p>',
                        hash: bytes(4),
                    },
                },
                {
                    deduplicationKey: bytes(5),
                    sourceId: 'oversized',
                    title: 'Oversized content',
                    url: null,
                    author: null,
                    publishedAt: now - 1,
                    sourceUpdatedAt: null,
                    updateMask: allEntryFields,
                    filteredUserIds: [],
                    content: { type: 'oversized' },
                },
            ],
        });

        await expect(
            first<{
                name: string;
                site_url: string | null;
                favicon_url: string | null;
                feed_favicon_url: string | null;
                favicon_asset_hash: string | null;
                favicon_is_dark: number | null;
                favicon_updated_at: number | null;
            }>(
                `SELECT name, site_url, favicon_url, feed_favicon_url,
                    favicon_asset_hash, favicon_is_dark, favicon_updated_at
                 FROM feeds WHERE id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            name: 'Updated feed name',
            site_url: 'https://jobs.example.test/',
            favicon_url: 'https://jobs.example.test/old-icon.png',
            feed_favicon_url: 'https://jobs.example.test/favicon.ico',
            favicon_asset_hash: 'e'.repeat(64),
            favicon_is_dark: 1,
            favicon_updated_at: null,
        });
        await expect(
            scalar(
                `SELECT COUNT(*) AS value FROM entry_contents c
                 JOIN entries e ON e.id = c.entry_id WHERE e.feed_id = ?`,
                [feedId],
            ),
        ).resolves.toBe(1);
        await expect(
            first<{
                entries_seen: number;
                entries_created: number;
                entries_updated: number;
            }>(
                `SELECT entries_seen, entries_created, entries_updated
                 FROM feed_refreshes WHERE id = ?`,
                [362_001],
            ),
        ).resolves.toEqual({
            entries_seen: 2,
            entries_created: 2,
            entries_updated: 0,
        });
        await expect(
            run(
                d1.all<{ source_id: string; content_status: string }>({
                    sql: `SELECT source_id, content_status FROM entries
                          WHERE feed_id = ? ORDER BY id`,
                    bindings: [feedId],
                }),
            ).then((result) => result.results),
        ).resolves.toEqual([
            { source_id: 'stored', content_status: 'stored' },
            { source_id: 'oversized', content_status: 'oversized' },
        ]);
    });

    it('preserves a selected favicon when advertised metadata is unchanged', async () => {
        const now = 2_100_005_200_000;
        const feedId = 363_501;
        const advertisedUrl = 'https://jobs.example.test/feed-icon.png';
        const selectedUrl = 'https://jobs.example.test/selected-icon.png';
        const assetHash = 'f'.repeat(64);
        await insertFeed(feedId, now);
        await run(
            d1.run({
                sql: `UPDATE feeds
                    SET feed_favicon_url = ?, favicon_url = ?,
                        favicon_asset_hash = ?, favicon_is_dark = 1,
                        favicon_updated_at = ?
                    WHERE id = ?`,
                bindings: [advertisedUrl, selectedUrl, assetHash, now, feedId],
            }),
        );

        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 363_512,
            completedAt: now + 1,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 1,
            notModified: false,
            faviconUrl: advertisedUrl,
            entries: [],
        });

        await expect(
            first(
                `SELECT feed_favicon_url, favicon_url, favicon_asset_hash,
                    favicon_is_dark, favicon_updated_at
                 FROM feeds WHERE id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            feed_favicon_url: advertisedUrl,
            favicon_url: selectedUrl,
            favicon_asset_hash: assetHash,
            favicon_is_dark: 1,
            favicon_updated_at: now,
        });

        const clearedAt = now + 60_000;
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 363_522,
            completedAt: clearedAt + 1,
            etag: null,
            lastModified: null,
            nextRefreshAt: clearedAt + 60_000,
            httpStatus: 200,
            durationMs: 1,
            notModified: false,
            faviconUrl: null,
            entries: [],
        });
        await expect(
            first(
                `SELECT feed_favicon_url, favicon_url, favicon_asset_hash,
                    favicon_is_dark, favicon_updated_at
                 FROM feeds WHERE id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            feed_favicon_url: null,
            favicon_url: selectedUrl,
            favicon_asset_hash: assetHash,
            favicon_is_dark: 1,
            favicon_updated_at: null,
        });
    });

    it('preserves metadata and content omitted by sparse updates', async () => {
        const now = 2_100_005_250_000;
        const feedId = 364_001;
        const deduplicationKey = bytes(64);
        await insertFeed(feedId, now);
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 364_103,
            completedAt: now + 1,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 1,
            notModified: false,
            entries: [
                {
                    deduplicationKey,
                    sourceId: 'stable-guid',
                    title: 'Complete title',
                    url: 'https://jobs.example.test/complete',
                    author: 'Complete author',
                    publishedAt: now - 10_000,
                    sourceUpdatedAt: now - 5_000,
                    updateMask: allEntryFields,
                    filteredUserIds: [],
                    content: {
                        type: 'stored',
                        html: '<p>Complete article</p>',
                        hash: bytes(65),
                    },
                },
            ],
        });
        const before = await first<{
            id: number;
            title: string;
            url: string | null;
            author: string | null;
            published_at: number;
            source_updated_at: number | null;
            content_status: string;
            content_html: string | null;
            content_hash: string | null;
            updated_at: number;
            content_updated_at: number | null;
        }>(
            `SELECT e.id, e.title, e.url, e.author, e.published_at,
                e.source_updated_at, e.content_status, ec.content_html,
                hex(ec.content_hash) AS content_hash, e.updated_at,
                ec.updated_at AS content_updated_at
             FROM entries e
             LEFT JOIN entry_contents ec ON ec.entry_id = e.id
             WHERE e.feed_id = ?`,
            [feedId],
        );

        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 364_203,
            completedAt: now + 3,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 1,
            notModified: false,
            entries: [
                {
                    deduplicationKey,
                    sourceId: 'stable-guid',
                    title: 'Untitled',
                    url: null,
                    author: null,
                    publishedAt: now + 3,
                    sourceUpdatedAt: null,
                    updateMask: {
                        title: false,
                        url: false,
                        author: false,
                        publishedAt: false,
                        sourceUpdatedAt: false,
                        content: false,
                    },
                    filteredUserIds: [],
                    content: { type: 'empty' },
                },
            ],
        });
        await expect(
            first(
                `SELECT e.id, e.title, e.url, e.author, e.published_at,
                    e.source_updated_at, e.content_status, ec.content_html,
                    hex(ec.content_hash) AS content_hash, e.updated_at,
                    ec.updated_at AS content_updated_at
                 FROM entries e
                 LEFT JOIN entry_contents ec ON ec.entry_id = e.id
                 WHERE e.feed_id = ?`,
                [feedId],
            ),
        ).resolves.toEqual(before);
    });

    it('does not rewrite identical entry metadata or content', async () => {
        const now = 2_100_005_400_000;
        const feedId = 364_401;
        const deduplicationKey = bytes(74);
        const stableContent = {
            type: 'stored' as const,
            html: '<p>Stable article</p>',
            hash: bytes(75),
        };
        await insertFeed(feedId, now);

        const commit = async (input: {
            readonly historyId: number;
            readonly completedAt: number;
            readonly content: {
                readonly type: 'stored';
                readonly html: string;
                readonly hash: Uint8Array;
            };
        }) => {
            await commitApplied({
                target: await targetOf(feedId),
                subscriptionFilterRevisions: [],
                historyId: input.historyId,
                completedAt: input.completedAt,
                etag: null,
                lastModified: null,
                nextRefreshAt: now + 60_000,
                httpStatus: 200,
                durationMs: 1,
                notModified: false,
                entries: [
                    {
                        deduplicationKey,
                        sourceId: 'stable-entry',
                        title: 'Stable title',
                        url: 'https://jobs.example.test/stable',
                        author: 'Stable author',
                        publishedAt: now - 10_000,
                        sourceUpdatedAt: now - 5_000,
                        updateMask: allEntryFields,
                        filteredUserIds: [],
                        content: input.content,
                    },
                ],
            });
        };
        const timestamps = () =>
            first<{
                readonly updated_at: number;
                readonly content_updated_at: number;
            }>(
                `SELECT e.updated_at, ec.updated_at AS content_updated_at
                 FROM entries e
                 JOIN entry_contents ec ON ec.entry_id = e.id
                 WHERE e.feed_id = ?`,
                [feedId],
            );

        await commit({
            historyId: 364_412,
            completedAt: now + 1,
            content: stableContent,
        });
        await expect(timestamps()).resolves.toEqual({
            updated_at: now + 1,
            content_updated_at: now + 1,
        });

        await commit({
            historyId: 364_422,
            completedAt: now + 3,
            content: stableContent,
        });
        await expect(timestamps()).resolves.toEqual({
            updated_at: now + 1,
            content_updated_at: now + 1,
        });
        await expect(
            first<{
                readonly entries_created: number;
                readonly entries_updated: number;
            }>(
                `SELECT entries_created, entries_updated
                 FROM feed_refreshes WHERE id = ?`,
                [364_422],
            ),
        ).resolves.toEqual({ entries_created: 0, entries_updated: 0 });

        await commit({
            historyId: 364_432,
            completedAt: now + 5,
            content: {
                ...stableContent,
                html: '<p>Changed article</p>',
                hash: bytes(76),
            },
        });
        await expect(timestamps()).resolves.toEqual({
            updated_at: now + 5,
            content_updated_at: now + 5,
        });
        await expect(
            first<{
                readonly entries_created: number;
                readonly entries_updated: number;
            }>(
                `SELECT entries_created, entries_updated
                 FROM feed_refreshes WHERE id = ?`,
                [364_432],
            ),
        ).resolves.toEqual({ entries_created: 0, entries_updated: 1 });
    });

    it('updates sparse filter matches without clearing starred state', async () => {
        const now = 2_100_005_500_000;
        const userId = 365_001;
        const categoryId = 365_002;
        const feedId = 365_003;
        const deduplicationKey = bytes(36);
        await insertFeed(feedId, now);
        await run(
            d1.batch([
                {
                    sql: `INSERT INTO users (
                            id, webauthn_user_handle, username, email,
                            display_name, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        bytes(37),
                        'filter-reader',
                        'filter-reader@example.test',
                        'Filter Reader',
                        now,
                        now,
                    ],
                },
                {
                    sql: `INSERT INTO subscription_categories (
                            id, user_id, name, created_at, updated_at
                        ) VALUES (?, ?, 'Filtered', ?, ?)`,
                    bindings: [categoryId, userId, now, now],
                },
                {
                    sql: `INSERT INTO feed_subscriptions (
                            user_id, feed_id, category_id, filter_rules_json,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        feedId,
                        categoryId,
                        '{"exclude_title":["sponsor"],"exclude_content":[],"exclude_author":[]}',
                        now,
                        now,
                    ],
                },
            ]),
        );
        await expect(
            repository.loadFeedInput(await targetOf(feedId)),
        ).resolves.toMatchObject({
            subscriptionFilters: [
                {
                    userId,
                    filterRevision: 0,
                    rules: {
                        excludeTitle: ['sponsor'],
                        excludeContent: [],
                        excludeAuthor: [],
                    },
                },
            ],
        });
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [{ userId, filterRevision: 0 }],
            historyId: 365_103,
            completedAt: now + 1,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 5,
            notModified: false,
            entries: [
                {
                    deduplicationKey,
                    sourceId: 'filtered-entry',
                    title: 'Sponsored post',
                    url: null,
                    author: null,
                    publishedAt: now,
                    sourceUpdatedAt: null,
                    updateMask: allEntryFields,
                    filteredUserIds: [userId],
                    content: { type: 'empty' },
                },
            ],
        });
        const persistedEntryId = await scalar(
            'SELECT id AS value FROM entries WHERE feed_id = ?',
            [feedId],
        );
        await expect(
            first<{ filtered_at: number | null }>(
                `SELECT filtered_at FROM entry_interactions
                 WHERE user_id = ? AND entry_id = ?`,
                [userId, persistedEntryId],
            ),
        ).resolves.toEqual({ filtered_at: now + 1 });

        await run(
            d1.run({
                sql: `UPDATE entry_interactions
                    SET starred_at = ?, updated_at = ?
                    WHERE user_id = ? AND entry_id = ?`,
                bindings: [now + 2, now + 2, userId, persistedEntryId],
            }),
        );
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [{ userId, filterRevision: 0 }],
            historyId: 365_203,
            completedAt: now + 4,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + 60_000,
            httpStatus: 200,
            durationMs: 5,
            notModified: false,
            entries: [
                {
                    deduplicationKey,
                    sourceId: 'filtered-entry',
                    title: 'Ordinary post',
                    url: null,
                    author: null,
                    publishedAt: now,
                    sourceUpdatedAt: null,
                    updateMask: allEntryFields,
                    filteredUserIds: [],
                    content: { type: 'empty' },
                },
            ],
        });
        await expect(
            first<{
                filtered_at: number | null;
                starred_at: number | null;
            }>(
                `SELECT filtered_at, starred_at FROM entry_interactions
                 WHERE user_id = ? AND entry_id = ?`,
                [userId, persistedEntryId],
            ),
        ).resolves.toEqual({
            filtered_at: null,
            starred_at: now + 2,
        });
    });

    it('does not apply stale refresh filter results after a rebuild', async () => {
        const now = 2_100_005_650_000;
        const userId = 366_001;
        const categoryId = 366_002;
        const feedId = 366_003;
        const firstEntryId = 366_004;
        const secondEntryId = 366_005;
        const firstKey = bytes(66);
        const secondKey = bytes(67);
        await insertFeed(feedId, now);
        await run(
            d1.batch([
                {
                    sql: `INSERT INTO users (
                            id, webauthn_user_handle, username, email,
                            display_name, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        bytes(68),
                        'filter-race-reader',
                        'filter-race-reader@example.test',
                        'Filter Race Reader',
                        now,
                        now,
                    ],
                },
                {
                    sql: `INSERT INTO subscription_categories (
                            id, user_id, name, created_at, updated_at
                        ) VALUES (?, ?, 'Filter race', ?, ?)`,
                    bindings: [categoryId, userId, now, now],
                },
                {
                    sql: `INSERT INTO feed_subscriptions (
                            user_id, feed_id, category_id, filter_rules_json,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        feedId,
                        categoryId,
                        '{"exclude_title":["Old"],"exclude_content":[],"exclude_author":[]}',
                        now,
                        now,
                    ],
                },
                {
                    sql: `INSERT INTO entries (
                            id, feed_id, deduplication_key, source_id, title,
                            published_at, content_status, created_at, updated_at
                        ) VALUES (?, ?, ?, 'race-first', 'New blocked', ?,
                            'empty', ?, ?)`,
                    bindings: [firstEntryId, feedId, firstKey, now, now, now],
                },
                {
                    sql: `INSERT INTO entries (
                            id, feed_id, deduplication_key, source_id, title,
                            published_at, content_status, created_at, updated_at
                        ) VALUES (?, ?, ?, 'race-second', 'Old blocked', ?,
                            'empty', ?, ?)`,
                    bindings: [secondEntryId, feedId, secondKey, now, now, now],
                },
                {
                    sql: `INSERT INTO entry_interactions (
                            user_id, feed_id, entry_id, starred_at,
                            filtered_at, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, NULL, ?, ?),
                                 (?, ?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        userId,
                        feedId,
                        firstEntryId,
                        now,
                        now,
                        now,
                        userId,
                        feedId,
                        secondEntryId,
                        now,
                        now,
                        now,
                        now,
                    ],
                },
            ]),
        );
        const target = await targetOf(feedId);
        const refreshInput = await repository.loadFeedInput(target);
        if (refreshInput === null) throw new Error('Expected refresh input');
        expect(refreshInput.subscriptionFilters).toMatchObject([
            { userId, filterRevision: 0 },
        ]);

        const subscriptions = buildService(SubscriptionRepository.make);
        const window = await run(
            subscriptions.filterEntryWindow(userId, feedId),
        );
        await run(
            atTime(now + 1)(
                subscriptions.updateSubscriptionWithFilterRebuild(
                    userId,
                    feedId,
                    categoryId,
                    null,
                    {
                        excludeTitle: ['New'],
                        excludeContent: [],
                        excludeAuthor: [],
                    },
                    window.filterRevision,
                    window.throughId ?? 0,
                    [firstEntryId],
                ),
            ),
        );

        await expect(
            repository.commitRefresh({
                target,
                subscriptionFilterRevisions:
                    refreshInput.subscriptionFilters.map(
                        ({ userId: snapshotUserId, filterRevision }) => ({
                            userId: snapshotUserId,
                            filterRevision,
                        }),
                    ),
                historyId: 366_103,
                completedAt: now + 2,
                etag: null,
                lastModified: null,
                nextRefreshAt: now + 60_000,
                httpStatus: 200,
                durationMs: 5,
                notModified: false,
                entries: [
                    {
                        deduplicationKey: firstKey,
                        sourceId: 'race-first',
                        title: 'Ordinary first',
                        url: null,
                        author: null,
                        publishedAt: now,
                        sourceUpdatedAt: null,
                        updateMask: allEntryFields,
                        filteredUserIds: [],
                        content: { type: 'empty' },
                    },
                    {
                        deduplicationKey: secondKey,
                        sourceId: 'race-second',
                        title: 'Old blocked',
                        url: null,
                        author: null,
                        publishedAt: now,
                        sourceUpdatedAt: null,
                        updateMask: allEntryFields,
                        filteredUserIds: [userId],
                        content: { type: 'empty' },
                    },
                ],
            }),
        ).resolves.toBe('stale');

        await expect(
            run(
                d1.all<{
                    entry_id: number;
                    title: string;
                    starred_at: number | null;
                    filtered_at: number | null;
                }>({
                    sql: `SELECT e.id AS entry_id, e.title,
                            ei.starred_at, ei.filtered_at
                        FROM entries e
                        LEFT JOIN entry_interactions ei
                          ON ei.user_id = ? AND ei.entry_id = e.id
                        WHERE e.feed_id = ? ORDER BY e.id`,
                    bindings: [userId, feedId],
                }),
            ).then((result) => result.results),
        ).resolves.toEqual([
            {
                entry_id: firstEntryId,
                title: 'New blocked',
                starred_at: now,
                filtered_at: now + 1,
            },
            {
                entry_id: secondEntryId,
                title: 'Old blocked',
                starred_at: now,
                filtered_at: null,
            },
        ]);
        await expect(
            first<{ filter_revision: number; filter_rules_json: string }>(
                `SELECT filter_revision, filter_rules_json
                 FROM feed_subscriptions WHERE user_id = ? AND feed_id = ?`,
                [userId, feedId],
            ),
        ).resolves.toEqual({
            filter_revision: 1,
            filter_rules_json:
                '{"exclude_title":["New"],"exclude_content":[],"exclude_author":[]}',
        });
        await expect(refreshState(feedId)).resolves.toMatchObject({
            feed: { next_refresh_at: now },
            history: [],
        });
        // The feed is still at the slot: a retry reads the new filter.
        await expect(repository.loadFeedInput(target)).resolves.toMatchObject({
            subscriptionFilters: [{ userId, filterRevision: 1 }],
        });
    });

    it('labels a feed gone after repeated missing refreshes but keeps refreshing it', async () => {
        const now = 2_100_005_750_000;
        const feedId = 368_001;
        await insertFeed(feedId, now);

        let attemptAt = now;
        for (
            let refresh = 1;
            refresh <= GONE_AFTER_NOT_FOUND_REFRESHES;
            refresh += 1
        ) {
            await recordApplied({
                target: await targetOf(feedId),
                historyId: 368_101 + refresh * 10,
                failedAt: attemptAt + 1,
                markGone: true,
                errorClass: 'FeedHttpError',
                errorMessage: 'Feed returned HTTP 410',
                httpStatus: 410,
                durationMs: 1,
                retryAfterAt: null,
            });
            const feed = await first<{
                is_gone: number;
                consecutive_not_found_failures: number;
                next_refresh_at: number;
            }>(
                `SELECT is_gone, consecutive_not_found_failures, next_refresh_at
                 FROM feeds WHERE id = ?`,
                [feedId],
            );
            expect(feed).toMatchObject({
                is_gone: refresh === GONE_AFTER_NOT_FOUND_REFRESHES ? 1 : 0,
                consecutive_not_found_failures: refresh,
            });
            attemptAt = feed?.next_refresh_at ?? Number.NaN;
        }

        // A gone feed stays on the daily schedule.
        await expect(
            repository.listDueFeeds(attemptAt, 100),
        ).resolves.toContainEqual({ id: feedId, nextRefreshAt: attemptAt });
        await expect(
            repository.loadFeedInput(await targetOf(feedId)),
        ).resolves.toMatchObject({ feedId, slot: attemptAt });
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 368_303,
            completedAt: attemptAt + 1,
            etag: null,
            lastModified: null,
            nextRefreshAt: attemptAt + DEFAULT_REFRESH_INTERVAL_MS,
            httpStatus: 304,
            durationMs: 1,
            notModified: true,
            entries: [],
        });
        await expect(
            first<{
                is_gone: number;
                consecutive_not_found_failures: number;
                consecutive_failures: number;
            }>(
                `SELECT is_gone, consecutive_not_found_failures,
                    consecutive_failures
                 FROM feeds WHERE id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            is_gone: 0,
            consecutive_not_found_failures: 0,
            consecutive_failures: 0,
        });
    });

    it('records a failure once, with bounded error text', async () => {
        const now = 2_100_006_000_000;
        const feedId = 370_001;
        const failedAt = now + 1;
        await insertFeed(feedId, now);
        const target = await targetOf(feedId);
        const input: RecordRefreshFailureInput = {
            target,
            historyId: 372_001,
            failedAt,
            markGone: true,
            errorClass: 'x'.repeat(100),
            errorMessage: 'm'.repeat(1_000),
            httpStatus: 404,
            durationMs: 50,
            retryAfterAt: null,
        };

        await recordApplied(input);
        await expect(
            first(
                `SELECT length(f.last_error_class) AS class_length,
                    length(f.last_error_message) AS message_length,
                    length(r.error_class) AS history_class_length,
                    length(r.error_message) AS history_message_length,
                    f.is_gone, f.consecutive_failures,
                    f.last_failed_refresh_at, f.next_refresh_at
                 FROM feeds f JOIN feed_refreshes r ON r.feed_id = f.id
                 WHERE f.id = ?`,
                [feedId],
            ),
        ).resolves.toEqual({
            class_length: 64,
            message_length: 512,
            history_class_length: 64,
            history_message_length: 512,
            is_gone: 0,
            consecutive_failures: 1,
            last_failed_refresh_at: failedAt,
            next_refresh_at: failedAt + 60 * 60_000,
        });
        const recorded = await refreshState(feedId);
        expect(recorded.daily).toMatchObject([
            { attempts_count: 1, failures_count: 1 },
        ]);

        // The same failure again, as a retried workflow step would record it.
        await expect(
            repository.recordRefreshFailure({
                ...input,
                historyId: 372_002,
                failedAt: failedAt + 1,
            }),
        ).resolves.toBe('superseded');
        await expect(refreshState(feedId)).resolves.toEqual(recorded);
    });

    it('stores the moved feed URL until a refresh succeeds', async () => {
        const now = 2_100_006_250_000;
        const feedId = 373_001;
        await insertFeed(feedId, now);
        const movedTo = async () =>
            (
                await first<{ moved_to_url: string | null }>(
                    'SELECT moved_to_url FROM feeds WHERE id = ?',
                    [feedId],
                )
            )?.moved_to_url;
        const fail = async (
            refresh: number,
            at: number,
            movedToUrl: string | null | undefined,
        ) => {
            await recordApplied({
                target: await targetOf(feedId),
                historyId: 373_101 + refresh * 10,
                failedAt: at,
                markGone: true,
                ...(movedToUrl === undefined ? {} : { movedToUrl }),
                errorClass: 'FeedHttpError',
                errorMessage: 'Feed returned HTTP 404',
                httpStatus: 404,
                durationMs: 1,
                retryAfterAt: null,
            });
        };

        await fail(1, now, 'https://jobs-373001.example.test/rss.xml');
        await expect(movedTo()).resolves.toBe(
            'https://jobs-373001.example.test/rss.xml',
        );
        // A failure without a check keeps the stored URL.
        await fail(2, now + 1, undefined);
        await expect(movedTo()).resolves.toBe(
            'https://jobs-373001.example.test/rss.xml',
        );
        await fail(3, now + 2, null);
        await expect(movedTo()).resolves.toBeNull();

        await fail(4, now + 3, 'https://jobs-373001.example.test/atom.xml');
        await commitApplied({
            target: await targetOf(feedId),
            subscriptionFilterRevisions: [],
            historyId: 373_503,
            completedAt: now + 5,
            etag: null,
            lastModified: null,
            nextRefreshAt: now + DEFAULT_REFRESH_INTERVAL_MS,
            httpStatus: 304,
            durationMs: 1,
            notModified: true,
            entries: [],
        });
        await expect(movedTo()).resolves.toBeNull();
    });

    it('backs off failing feeds up to one refresh a day', async () => {
        const now = 2_100_006_500_000;
        const feedId = 375_001;
        await insertFeed(feedId, now);
        const hour = 60 * 60_000;

        const fail = async (
            refresh: number,
            at: number,
            retryAfterAt: number | null = null,
        ) => {
            await recordApplied({
                target: await targetOf(feedId),
                historyId: 375_101 + refresh * 10,
                failedAt: at,
                errorClass: 'FeedHttpError',
                errorMessage: 'Feed returned HTTP 503',
                httpStatus: 503,
                durationMs: 5,
                retryAfterAt,
            });
            return (
                (
                    await first<{ next_refresh_at: number }>(
                        'SELECT next_refresh_at FROM feeds WHERE id = ?',
                        [feedId],
                    )
                )?.next_refresh_at ?? Number.NaN
            );
        };

        const waits: number[] = [];
        let at = now;
        for (let refresh = 1; refresh <= 6; refresh += 1) {
            const next = await fail(refresh, at);
            waits.push((next - at) / hour);
            at = next;
        }
        expect(waits).toEqual([1, 3, 6, 12, 24, 24]);

        // A longer Retry-After wins over the backoff.
        await expect(fail(7, at, at + 30 * hour)).resolves.toBe(at + 30 * hour);
        await expect(
            first<{ consecutive_failures: number }>(
                'SELECT consecutive_failures FROM feeds WHERE id = ?',
                [feedId],
            ),
        ).resolves.toEqual({ consecutive_failures: 7 });
    });
    it('deletes old history without deleting each feed newest row', async () => {
        const now = 2_100_007_000_000;
        const historyFeed = 383_001;
        await insertFeed(historyFeed, now);
        await run(
            d1.batch([
                {
                    sql: `INSERT INTO feed_refreshes (
                            id, feed_id, refreshed_at, was_successful,
                            created_at
                        ) VALUES (?, ?, ?, 1, ?)`,
                    bindings: [384_001, historyFeed, 1_000, 1_000],
                },
                {
                    sql: `INSERT INTO feed_refreshes (
                            id, feed_id, refreshed_at, was_successful,
                            created_at
                        ) VALUES (?, ?, ?, 1, ?)`,
                    bindings: [384_002, historyFeed, 2_000, 2_000],
                },
            ]),
        );
        await expect(repository.cleanupRefreshHistory(10_000, 1)).resolves.toBe(
            1,
        );
        await expect(
            run(
                d1.all<{ id: number }>({
                    sql: 'SELECT id FROM feed_refreshes WHERE feed_id = ?',
                    bindings: [historyFeed],
                }),
            ).then((result) => result.results),
        ).resolves.toEqual([{ id: 384_002 }]);
        await expect(
            repository.cleanupRefreshHistory(10_000, 10),
        ).resolves.toBe(0);
    });
});
