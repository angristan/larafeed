import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { makeD1 } from '../infrastructure/d1';
import { Reader } from '../reader/service';
import { atTime, buildService } from '../test/services';
import {
    Compat,
    MAX_FEVER_ITEMS,
    MAX_GOOGLE_CONTENT_ITEMS,
} from './repository';

const d1 = makeD1(env.DB);
const repository = buildService(Compat.make);
const reader = buildService(Reader.make({ proxyImages: false }));
const now = 1_850_000_000_000;
const bytes = (value: number) => new Uint8Array(32).fill(value % 251 || 1);

const insertUser = (id: number) =>
    d1.run({
        sql: `INSERT INTO users (
            id, webauthn_user_handle, username, email, display_name,
            created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        bindings: [
            id,
            bytes(id),
            `compat-${id}`,
            `compat-${id}@example.test`,
            `Compat ${id}`,
            now,
            now,
        ],
    });
const insertFeed = (id: number) =>
    d1.run({
        sql: `INSERT INTO feeds (
            id, name, feed_url, next_refresh_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?)`,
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
    d1.batch([
        {
            sql: `INSERT INTO subscription_categories (
                id, user_id, name, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [categoryId, userId, `Category ${categoryId}`, now, now],
        },
        {
            sql: `INSERT INTO feed_subscriptions (
                user_id, feed_id, category_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?)`,
            bindings: [userId, feedId, categoryId, now, now],
        },
    ]);
const insertEntries = (feedId: number, firstId: number, count: number) =>
    d1
        .batch(
            Array.from({ length: count }, (_, index) => {
                const id = firstId + index;
                return {
                    sql: `INSERT INTO entries (
                    id, feed_id, deduplication_key, title, url, published_at,
                    content_status, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, 'stored', ?, ?)`,
                    bindings: [
                        id,
                        feedId,
                        bytes(index + 1),
                        `Entry ${id}`,
                        `https://example.test/items/${id}`,
                        now + index,
                        now + index,
                        now + index,
                    ],
                };
            }),
        )
        .pipe(
            Effect.flatMap(() =>
                d1.batch(
                    Array.from({ length: count }, (_, index) => {
                        const id = firstId + index;
                        const content = `<p>Content ${id}</p>`;
                        return {
                            sql: `INSERT INTO entry_contents (
                            entry_id, content_html, content_hash,
                            encoded_size_bytes, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?)`,
                            bindings: [
                                id,
                                content,
                                bytes(index + 101),
                                new TextEncoder().encode(content).byteLength,
                                now,
                                now,
                            ],
                        };
                    }),
                ),
            ),
        );

describe('compatibility D1 repository', () => {
    it('enforces ownership and uses sparse reader mutations', async () => {
        const ownerId = 7_110_001;
        const otherId = 7_110_002;
        const ownerFeedId = 7_120_001;
        const otherFeedId = 7_120_002;
        const entryId = 7_140_001;
        const otherEntryId = 7_140_002;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(ownerId);
                yield* insertUser(otherId);
                yield* insertFeed(ownerFeedId);
                yield* insertFeed(otherFeedId);
                yield* subscribe(ownerId, ownerFeedId, 7_130_001);
                yield* subscribe(otherId, otherFeedId, 7_130_002);
                yield* insertEntries(ownerFeedId, entryId, 1);
                yield* insertEntries(otherFeedId, otherEntryId, 1);
            }),
        );

        await expect(
            Effect.runPromise(
                repository.findEntries(ownerId, [entryId, otherEntryId]),
            ),
        ).resolves.toMatchObject([{ id: entryId }]);
        await expect(
            Effect.runPromise(repository.listItemIds(ownerId, 'all', 1)),
        ).resolves.toEqual([entryId]);

        await Effect.runPromise(
            atTime(now + 1)(reader.setStarred(ownerId, entryId, true)),
        );
        expect(
            await env.DB.prepare(
                'SELECT COUNT(*) AS count FROM entry_interactions WHERE user_id = ?',
            )
                .bind(ownerId)
                .first<number>('count'),
        ).toBe(1);
        await Effect.runPromise(
            atTime(now + 2)(reader.setStarred(ownerId, entryId, false)),
        );
        expect(
            await env.DB.prepare(
                'SELECT COUNT(*) AS count FROM entry_interactions WHERE user_id = ?',
            )
                .bind(ownerId)
                .first<number>('count'),
        ).toBe(0);
        expect(
            await env.DB.prepare(
                'SELECT COUNT(*) AS count FROM entry_interactions WHERE user_id = ?',
            )
                .bind(otherId)
                .first<number>('count'),
        ).toBe(0);
    });

    it('applies bulk read and star changes only to visible entries', async () => {
        const ownerId = 7_410_001;
        const otherId = 7_410_002;
        const ownerFeedId = 7_420_001;
        const otherFeedId = 7_420_002;
        const firstId = 7_440_001;
        const otherEntryId = 7_449_001;
        // More than one D1 batch of bulk changes.
        const count = 45;
        const ownerIds = Array.from(
            { length: count },
            (_, index) => firstId + index,
        );
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(ownerId);
                yield* insertUser(otherId);
                yield* insertFeed(ownerFeedId);
                yield* insertFeed(otherFeedId);
                yield* subscribe(ownerId, ownerFeedId, 7_430_001);
                yield* subscribe(otherId, otherFeedId, 7_430_002);
                yield* insertEntries(ownerFeedId, firstId, count);
                yield* insertEntries(otherFeedId, otherEntryId, 1);
            }),
        );
        const interactions = (userId: number) =>
            env.DB.prepare(
                `SELECT entry_id, read_override, starred_at
                 FROM entry_interactions WHERE user_id = ? ORDER BY entry_id`,
            )
                .bind(userId)
                .all<{
                    entry_id: number;
                    read_override: number | null;
                    starred_at: number | null;
                }>()
                .then((result) => result.results);

        await expect(
            Effect.runPromise(
                atTime(now + 1)(
                    reader.setReadMany(
                        ownerId,
                        [...ownerIds, otherEntryId, 7_499_999],
                        true,
                    ),
                ),
            ),
        ).resolves.toBe(count);
        await expect(
            Effect.runPromise(
                atTime(now + 2)(
                    reader.setStarredMany(
                        ownerId,
                        [firstId, firstId + count - 1, otherEntryId],
                        true,
                    ),
                ),
            ),
        ).resolves.toBe(2);
        const afterRead = await interactions(ownerId);
        expect(afterRead.map((row) => row.entry_id)).toEqual(ownerIds);
        expect(afterRead.every((row) => row.read_override === 1)).toBe(true);
        expect(
            afterRead
                .filter((row) => row.starred_at !== null)
                .map((row) => row.entry_id),
        ).toEqual([firstId, firstId + count - 1]);

        await Effect.runPromise(
            atTime(now + 3)(reader.setReadMany(ownerId, ownerIds, false)),
        );
        // The entries are unread by default again, so only starred rows stay.
        expect(await interactions(ownerId)).toEqual([
            { entry_id: firstId, read_override: null, starred_at: now + 2 },
            {
                entry_id: firstId + count - 1,
                read_override: null,
                starred_at: now + 2,
            },
        ]);
        expect(await interactions(otherId)).toEqual([]);
    });

    it('loads a full Google Reader content batch', async () => {
        const userId = 7_310_001;
        const feedId = 7_320_001;
        const firstId = 7_340_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 7_330_001);
                yield* insertEntries(feedId, firstId, MAX_GOOGLE_CONTENT_ITEMS);
            }),
        );

        const requestedIds = Array.from(
            { length: MAX_GOOGLE_CONTENT_ITEMS },
            (_, index) => firstId + MAX_GOOGLE_CONTENT_ITEMS - index - 1,
        );
        const entries = await Effect.runPromise(
            repository.findEntries(userId, requestedIds),
        );

        expect(entries.map(({ id }) => id)).toEqual(requestedIds);
    });

    it('bounds Fever content pages and honors since_id and max_id', async () => {
        const userId = 7_210_001;
        const feedId = 7_220_001;
        const firstId = 7_240_001;
        await Effect.runPromise(
            Effect.gen(function* () {
                yield* insertUser(userId);
                yield* insertFeed(feedId);
                yield* subscribe(userId, feedId, 7_230_001);
                yield* insertEntries(feedId, firstId, MAX_FEVER_ITEMS + 2);
            }),
        );

        const latest = await Effect.runPromise(
            repository.listFeverItems(userId, {}),
        );
        expect(latest.total).toBe(MAX_FEVER_ITEMS + 2);
        expect(latest.entries).toHaveLength(MAX_FEVER_ITEMS);
        expect(latest.entries[0]?.id).toBe(firstId + MAX_FEVER_ITEMS + 1);

        const since = await Effect.runPromise(
            repository.listFeverItems(userId, {
                sinceId: firstId + MAX_FEVER_ITEMS - 1,
            }),
        );
        expect(since.entries.map(({ id }) => id)).toEqual([
            firstId + MAX_FEVER_ITEMS,
            firstId + MAX_FEVER_ITEMS + 1,
        ]);
        const before = await Effect.runPromise(
            repository.listFeverItems(userId, { maxId: firstId + 1 }),
        );
        expect(before.entries.map(({ id }) => id)).toEqual([
            firstId + 1,
            firstId,
        ]);
    });
});
