import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { NotFound } from '../errors';
import { makeD1 } from '../infrastructure/d1';
import { atTime, buildService } from '../test/services';
import { Reader } from './service';

const d1 = makeD1(env.DB);
const reader = buildService(Reader.make({ proxyImages: true }));
const now = 1_800_000_000_000;
const bytes = (value: number) => new Uint8Array(32).fill(value % 255 || 1);

const insertUser = (id: number) =>
    d1.run({
        sql: `INSERT INTO users (
                id, webauthn_user_handle, username, email, display_name,
                created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        bindings: [
            id,
            bytes(id),
            `reader-${id}`,
            `reader-${id}@example.test`,
            `Reader ${id}`,
            now,
            now,
        ],
    });

const insertFeed = (id: number) =>
    d1.run({
        sql: `INSERT INTO feeds (
                id, name, feed_url, favicon_is_dark,
                next_refresh_at, created_at, updated_at
            ) VALUES (?, ?, ?, 1, ?, ?, ?)`,
        bindings: [
            id,
            `Feed ${id}`,
            `https://example.test/${id}.xml`,
            now,
            now,
            now,
        ],
    });

const subscribe = (userId: number, feedId: number, categoryId: number) =>
    Effect.gen(function* () {
        yield* d1.run({
            sql: `INSERT INTO subscription_categories (
                    id, user_id, name, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [categoryId, userId, `Category ${categoryId}`, now, now],
        });
        yield* d1.run({
            sql: `INSERT INTO feed_subscriptions (
                    user_id, feed_id, category_id, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [userId, feedId, categoryId, now, now],
        });
    });

const insertEntry = (
    id: number,
    feedId: number,
    publishedAt: number,
    createdAt = publishedAt,
) =>
    d1.run({
        sql: `INSERT INTO entries (
                id, feed_id, deduplication_key, title, url, author,
                published_at, content_status, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'empty', ?, ?)`,
        bindings: [
            id,
            feedId,
            bytes(id),
            `Entry ${id}`,
            `https://example.test/entries/${id}`,
            'Author',
            publishedAt,
            createdAt,
            createdAt,
        ],
    });

const interactionCount = (userId: number, feedId?: number) =>
    Effect.runPromise(
        d1.first<number>(
            {
                sql:
                    feedId === undefined
                        ? 'SELECT COUNT(*) AS count FROM entry_interactions WHERE user_id = ?'
                        : 'SELECT COUNT(*) AS count FROM entry_interactions WHERE user_id = ? AND feed_id = ?',
                bindings: feedId === undefined ? [userId] : [userId, feedId],
            },
            'count',
        ),
    );

const list = (
    userId: number,
    overrides: Partial<Parameters<typeof reader.listEntries>[1]> = {},
) =>
    Effect.runPromise(
        reader.listEntries(userId, {
            scope: { type: 'all' },
            filter: 'all',
            orderBy: 'published_at',
            cursor: null,
            pageSize: 20,
            ...overrides,
        }),
    );

describe('reader D1 repository', () => {
    it('uses global and feed ordering indexes for bounded pages', async () => {
        const plans = await Promise.all([
            env.DB.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT id FROM entries
                 ORDER BY published_at DESC, id DESC LIMIT 20`,
            ).all<{ detail: string }>(),
            env.DB.prepare(
                `EXPLAIN QUERY PLAN
                 SELECT id FROM entries WHERE feed_id = ?
                 ORDER BY created_at DESC, id DESC LIMIT 20`,
            )
                .bind(1)
                .all<{ detail: string }>(),
        ]);

        expect(
            plans[0].results.map(({ detail }) => detail).join('\n'),
        ).toContain('entries_published_global');
        expect(
            plans[1].results.map(({ detail }) => detail).join('\n'),
        ).toContain('entries_feed_created');
    });

    it('uses ingestion watermarks with sparse read exceptions and late old publications', async () => {
        const userId = 11_001;
        const feedId = 12_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 13_001);
                yield* insertEntry(14_001, feedId, 500);
                yield* insertEntry(14_002, feedId, 400);
            }),
        );

        await expect(
            Effect.runPromise(
                atTime(1_900_000_000_000)(
                    reader.advanceReadThrough(userId, feedId),
                ),
            ),
        ).resolves.toEqual({ feedId, readThroughEntryId: 14_002 });

        await Effect.runPromise(insertEntry(14_003, feedId, 100));
        await expect(list(userId, { filter: 'unread' })).resolves.toMatchObject(
            {
                entries: [{ id: 14_003, read: false }],
                total: 1,
            },
        );

        await Effect.runPromise(
            atTime(now + 1)(reader.setRead(userId, 14_001, false)),
        );
        await Effect.runPromise(
            atTime(now + 2)(reader.setRead(userId, 14_003, true)),
        );
        const entries = await list(userId);
        expect(entries.entries.map(({ id, read }) => [id, read])).toEqual([
            [14_001, false],
            [14_002, true],
            [14_003, true],
        ]);

        await Effect.runPromise(
            atTime(now + 3)(reader.setRead(userId, 14_001, true)),
        );
        expect(await interactionCount(userId)).toBe(1);
        await expect(
            Effect.runPromise(reader.getCounts(userId)),
        ).resolves.toEqual({ total: 3, unread: 0, read: 3, starred: 0 });
    });

    it('enforces ownership and excludes filtered entries from every reader query', async () => {
        const ownerId = 21_001;
        const otherId = 21_002;
        const feedId = 22_001;
        const entryId = 24_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(ownerId);
                yield* insertUser(otherId);
                yield* insertFeed(feedId);
                yield* subscribe(ownerId, feedId, 23_001);
                yield* insertEntry(entryId, feedId, 500);
                yield* d1.run({
                    sql: `INSERT INTO entry_interactions (
                            user_id, feed_id, entry_id, starred_at, filtered_at,
                            created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
                    bindings: [ownerId, feedId, entryId, now, now, now, now],
                });
            }),
        );

        await expect(list(ownerId)).resolves.toMatchObject({
            entries: [],
            total: 0,
            nextCursor: null,
        });
        await expect(
            Effect.runPromise(reader.getCounts(ownerId)),
        ).resolves.toEqual({ total: 0, unread: 0, read: 0, starred: 0 });
        await expect(
            Effect.runPromise(reader.listSubscriptions(ownerId)),
        ).resolves.toMatchObject({
            subscriptions: [
                {
                    faviconUrl: null,
                    totalCount: 0,
                    unreadCount: 0,
                },
            ],
        });
        await expect(
            Effect.runPromise(reader.findEntry(ownerId, entryId)),
        ).rejects.toBeInstanceOf(NotFound);
        await expect(
            Effect.runPromise(
                atTime(now)(reader.setStarred(ownerId, entryId, false)),
            ),
        ).rejects.toBeInstanceOf(NotFound);

        await expect(
            Effect.runPromise(reader.findEntry(otherId, entryId)),
        ).rejects.toBeInstanceOf(NotFound);
        await expect(
            Effect.runPromise(
                atTime(now)(reader.setRead(otherId, entryId, true)),
            ),
        ).rejects.toBeInstanceOf(NotFound);
        await expect(
            Effect.runPromise(
                atTime(now)(reader.advanceReadThrough(otherId, feedId)),
            ),
        ).rejects.toBeInstanceOf(NotFound);
        expect(await interactionCount(otherId)).toBe(0);
    });

    it('keeps equal-time cursor pages deterministic for both orders', async () => {
        const userId = 31_001;
        const feedId = 32_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 33_001);
                yield* insertEntry(34_001, feedId, 777, 888);
                yield* insertEntry(34_002, feedId, 777, 888);
                yield* insertEntry(34_003, feedId, 777, 888);
            }),
        );

        for (const orderBy of ['published_at', 'created_at'] as const) {
            const orderValue = orderBy === 'published_at' ? 777 : 888;
            const first = await list(userId, { orderBy, pageSize: 2 });
            expect(first.entries.map(({ id }) => id)).toEqual([34_003, 34_002]);
            expect(first.total).toBe(3);
            expect(first.nextCursor).toBe(`${orderValue}:34002`);

            const second = await list(userId, {
                orderBy,
                cursor: { orderValue, id: 34_002 },
                pageSize: 2,
            });
            expect(second.entries.map(({ id }) => id)).toEqual([34_001]);
            expect(second.nextCursor).toBeNull();
        }
    });

    it('counts the scope for the first page and for new ingestions only', async () => {
        const userId = 61_001;
        const feedId = 62_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 63_001);
                yield* insertEntry(64_001, feedId, 100, 1_000);
                yield* insertEntry(64_002, feedId, 200, 2_000);
                yield* insertEntry(64_003, feedId, 300, 3_000);
            }),
        );
        const page = (
            overrides: Partial<Parameters<typeof reader.listEntryPage>[1]>,
        ) =>
            Effect.runPromise(
                reader.listEntryPage(userId, {
                    scope: { type: 'all' },
                    filter: 'all',
                    orderBy: 'created_at',
                    cursor: null,
                    pageSize: 2,
                    ...overrides,
                }),
            );

        const first = await page({});
        expect(first.entries.map(({ id }) => id)).toEqual([64_003, 64_002]);
        expect(first.total).toBe(3);
        expect(first.nextCursor).toBe('2000:64002');

        const second = await page({
            cursor: { orderValue: 2_000, id: 64_002 },
        });
        expect(second.entries.map(({ id }) => id)).toEqual([64_001]);
        expect(second.total).toBeNull();
        expect(second.nextCursor).toBeNull();

        // The reader's new-entry check: only entries after the newest cached.
        const fresh = await page({ pageSize: 1, range: { from: 2_001 } });
        expect(fresh.entries.map(({ id }) => id)).toEqual([64_003]);
        expect(fresh.total).toBe(1);
    });

    it('does not skip entries when earlier ones leave the filtered set', async () => {
        const userId = 35_001;
        const feedId = 36_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 37_001);
                yield* insertEntry(38_004, feedId, 400);
                yield* insertEntry(38_003, feedId, 300);
                yield* insertEntry(38_002, feedId, 200);
                yield* insertEntry(38_001, feedId, 100);
            }),
        );

        const first = await list(userId, { filter: 'unread', pageSize: 2 });
        expect(first.entries.map(({ id }) => id)).toEqual([38_004, 38_003]);

        // Reading the first page must not shift the next one.
        await Effect.runPromise(
            atTime(now + 1)(reader.setRead(userId, 38_004, true)),
        );
        await Effect.runPromise(
            atTime(now + 2)(reader.setRead(userId, 38_003, true)),
        );

        const second = await list(userId, {
            filter: 'unread',
            cursor: { orderValue: 300, id: 38_003 },
            pageSize: 2,
        });
        expect(second.entries.map(({ id }) => id)).toEqual([38_002, 38_001]);
        expect(second.nextCursor).toBeNull();
    });

    it('reads detail content without creating interaction state', async () => {
        const userId = 41_001;
        const feedId = 42_001;
        const entryId = 44_001;
        const content = '<p>Side-effect free</p>';
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 43_001);
                yield* insertEntry(entryId, feedId, 500);
                yield* d1.run({
                    sql: `INSERT INTO entry_contents (
                            entry_id, content_html, content_hash,
                            encoded_size_bytes, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?)`,
                    bindings: [
                        entryId,
                        content,
                        bytes(entryId),
                        new TextEncoder().encode(content).byteLength,
                        now,
                        now,
                    ],
                });
            }),
        );

        expect(await interactionCount(userId)).toBe(0);
        await expect(
            Effect.runPromise(reader.findEntry(userId, entryId)),
        ).resolves.toMatchObject({
            id: entryId,
            faviconUrl: null,
            contentHtml: content,
            read: false,
        });
        expect(await interactionCount(userId)).toBe(0);
    });

    it('returns the immutable asset URL for subscriptions and entries', async () => {
        const userId = 45_001;
        const feedId = 46_001;
        const entryId = 48_001;
        const hash = 'c'.repeat(64);
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 47_001);
                yield* insertEntry(entryId, feedId, 500);
                yield* d1.run({
                    sql: `UPDATE feeds SET favicon_url = ?,
                            favicon_asset_hash = ? WHERE id = ?`,
                    bindings: [
                        'https://publisher.example.test/favicon.ico',
                        hash,
                        feedId,
                    ],
                });
            }),
        );
        const expected = `/api/public/favicons/v1/${hash}.png`;

        await expect(
            Effect.runPromise(reader.listSubscriptions(userId)),
        ).resolves.toMatchObject({ subscriptions: [{ faviconUrl: expected }] });
        await expect(
            Effect.runPromise(
                reader.listEntries(userId, {
                    scope: { type: 'all' },
                    filter: 'all',
                    orderBy: 'published_at',
                    cursor: null,
                    pageSize: 20,
                }),
            ),
        ).resolves.toMatchObject({ entries: [{ faviconUrl: expected }] });
    });

    it('cleans sparse desired states and preserves non-read state through one watermark write', async () => {
        const userId = 51_001;
        const feedId = 52_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 53_001);
                yield* insertEntry(54_001, feedId, 300);
                yield* insertEntry(54_002, feedId, 200);
                yield* insertEntry(54_003, feedId, 100);
            }),
        );

        const firstStar = await Effect.runPromise(
            atTime(now + 1)(reader.setStarred(userId, 54_001, true)),
        );
        const repeatedStar = await Effect.runPromise(
            atTime(now + 2)(reader.setStarred(userId, 54_001, true)),
        );
        expect(repeatedStar.starredAt).toBe(firstStar.starredAt);
        await Effect.runPromise(
            atTime(now + 3)(reader.setArchived(userId, 54_001, true)),
        );
        await Effect.runPromise(
            atTime(now + 4)(reader.setRead(userId, 54_001, false)),
        );
        await Effect.runPromise(
            atTime(now + 5)(reader.setRead(userId, 54_002, true)),
        );
        await Effect.runPromise(
            d1.run({
                sql: `INSERT INTO entry_interactions (
                        user_id, feed_id, entry_id, read_override,
                        read_changed_at, filtered_at, created_at, updated_at
                    ) VALUES (?, ?, ?, 0, ?, ?, ?, ?)`,
                bindings: [userId, feedId, 54_003, now, now, now, now],
            }),
        );
        expect(await interactionCount(userId, feedId)).toBe(3);

        await expect(
            Effect.runPromise(
                atTime(now + 6)(reader.advanceReadThrough(userId, feedId)),
            ),
        ).resolves.toEqual({ feedId, readThroughEntryId: 54_003 });
        expect(await interactionCount(userId, feedId)).toBe(2);

        const rows = await Effect.runPromise(
            d1.all<{
                entry_id: number;
                read_override: number | null;
                starred_at: number | null;
                archived_at: number | null;
                filtered_at: number | null;
            }>({
                sql: `SELECT entry_id, read_override, starred_at,
                        archived_at, filtered_at
                    FROM entry_interactions
                    WHERE user_id = ? AND feed_id = ? ORDER BY entry_id`,
                bindings: [userId, feedId],
            }),
        );
        expect(rows.results).toEqual([
            {
                entry_id: 54_001,
                read_override: null,
                starred_at: now + 1,
                archived_at: now + 3,
                filtered_at: null,
            },
            {
                entry_id: 54_003,
                read_override: null,
                starred_at: null,
                archived_at: null,
                filtered_at: now,
            },
        ]);

        await Effect.runPromise(
            atTime(now + 7)(reader.advanceReadThrough(userId, feedId)),
        );
        expect(await interactionCount(userId, feedId)).toBe(2);
        const visible = await list(userId);
        expect(
            visible.entries.map(({ id, read, starred, archived }) => ({
                id,
                read,
                starred,
                archived,
            })),
        ).toEqual([
            { id: 54_001, read: true, starred: true, archived: true },
            { id: 54_002, read: true, starred: false, archived: false },
        ]);

        await Effect.runPromise(
            atTime(now + 8)(reader.setStarred(userId, 54_001, false)),
        );
        expect(await interactionCount(userId, feedId)).toBe(2);
        await expect(
            Effect.runPromise(
                d1.first<{
                    marked_read_count: number;
                    marked_unread_count: number;
                    saved_count: number;
                    unsaved_count: number;
                }>({
                    sql: `SELECT marked_read_count, marked_unread_count,
                            saved_count, unsaved_count
                        FROM chart_daily_activity
                        WHERE user_id = ? AND feed_id = ?`,
                    bindings: [userId, feedId],
                }),
            ),
        ).resolves.toEqual({
            marked_read_count: 2,
            marked_unread_count: 0,
            saved_count: 1,
            unsaved_count: 1,
        });
        await Effect.runPromise(
            atTime(now + 9)(reader.setArchived(userId, 54_001, false)),
        );
        expect(await interactionCount(userId, feedId)).toBe(1);
    });
});
