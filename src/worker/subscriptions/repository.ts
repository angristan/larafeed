import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';
import {
    and,
    count,
    desc,
    eq,
    exists,
    gt,
    inArray,
    isNotNull,
    isNull,
    lte,
    max,
    ne,
    notExists,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database, inIds, insertRow } from '../db/database';
import {
    chartDailyRefreshes,
    entries,
    entryContents,
    entryIdSequence,
    entryInteractions,
    feedIdSequence,
    feedRefreshes,
    feedSubscriptions,
    feeds,
    subscriptionCategories,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { feedFaviconUrl } from '../favicons/assets';
import { MAX_CONTENT_BYTES, type ProcessedRefreshEntry } from '../jobs';
import {
    countedInteractions,
    subscriptionTotalCount,
    subscriptionUnreadCount,
} from '../reader/service';
import { SubscriptionConflict } from './errors';
import { parseStoredFilterRules, serializeFilterRules } from './filter';

export interface DiscoveredFeedInput {
    readonly feedUrl: string;
    readonly name: string;
    readonly siteUrl: string | null;
    readonly faviconUrl: string | null;
    readonly etag: string | null;
    readonly lastModified: string | null;
    readonly publisherRefreshIntervalMs?: number | null;
    readonly httpStatus: number;
    readonly durationMs: number;
    readonly entries: readonly ProcessedRefreshEntry[];
    readonly historyId: number;
    readonly categoryId: number;
    readonly userId: number;
    readonly now: number;
    readonly nextRefreshAt: number;
}

export interface MoveSubscriptionStateInput {
    readonly userId: number;
    readonly oldFeedId: number;
    readonly newFeedId: number;
    /**
     * New-feed entries published at or before this time with no match in the
     * old feed are marked read. Null skips this step.
     */
    readonly readUnmatchedPublishedThrough: number | null;
}

const c = subscriptionCategories;
const f = feeds;
const fs = feedSubscriptions;
const e = entries;
const ec = entryContents;
const ei = entryInteractions;
const fr = feedRefreshes;
const history = alias(feedRefreshes, 'history');
const o = alias(entries, 'o');
const n = alias(entries, 'n');
const oi = alias(entryInteractions, 'oi');
const ofs = alias(feedSubscriptions, 'ofs');
type Entry = typeof o | typeof n;

const one = sql`1`;
const value = <T>(bound: T) => sql<T>`${bound}`;
const NULL = sql`NULL`;
const ownedBy = (userId: number, feedId: number) =>
    and(eq(fs.userId, userId), eq(fs.feedId, feedId));
const categoryJoin = and(eq(c.userId, fs.userId), eq(c.id, fs.categoryId));

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const categoryExists = (userId: number, categoryId: number) =>
        exists(
            db
                .select({ one })
                .from(c)
                .where(and(eq(c.userId, userId), eq(c.id, categoryId))),
        );
    const categories = (where: SQL | undefined) =>
        db
            .select({
                id: c.id,
                name: c.name,
                subscriptionCount: db.$count(
                    fs,
                    and(eq(fs.userId, c.userId), eq(fs.categoryId, c.id)),
                ),
            })
            .from(c)
            .where(where)
            .orderBy(sql`${c.name} COLLATE NOCASE`, c.id);

    const subscriptionRows = (where: SQL | undefined) =>
        db
            .select({
                feedId: fs.feedId,
                categoryId: fs.categoryId,
                // D1 returns batch rows as objects, so selected names must
                // be unique: categories.name would hide feeds.name.
                categoryName: sql<string>`${c.name}`.as('category_name'),
                feedName: f.name,
                customFeedName: fs.customFeedName,
                feedUrl: f.feedUrl,
                siteUrl: f.siteUrl,
                faviconUrl: f.faviconUrl,
                faviconAssetHash: f.faviconAssetHash,
                faviconIsDark: f.faviconIsDark,
                entryCount: subscriptionTotalCount,
                unreadCount: subscriptionUnreadCount,
                isGone: f.isGone,
                movedToUrl: sql<
                    string | null
                >`CASE WHEN ${f.movedToUrl} IS NOT ${fs.dismissedMovedUrl} THEN ${f.movedToUrl} END`,
                consecutiveFailures: f.consecutiveFailures,
                lastAttemptAt: f.lastAttemptAt,
                lastSuccessfulRefreshAt: f.lastSuccessfulRefreshAt,
                lastFailedRefreshAt: f.lastFailedRefreshAt,
                lastErrorClass: f.lastErrorClass,
                lastErrorMessage: f.lastErrorMessage,
                filterRulesJson: fs.filterRulesJson,
            })
            .from(fs)
            .innerJoin(f, eq(f.id, fs.feedId))
            .innerJoin(c, categoryJoin)
            .leftJoin(countedInteractions.table, countedInteractions.on)
            .where(where)
            .groupBy(fs.userId, fs.feedId)
            .orderBy(
                sql`COALESCE(${fs.customFeedName}, ${f.name}) COLLATE NOCASE`,
                fs.feedId,
            );
    /** The ten latest refreshes of each subscribed feed, newest first. */
    const recentRefreshes = (where: SQL | undefined) =>
        db
            .select({
                feedId: fr.feedId,
                id: fr.id,
                refreshedAt: fr.refreshedAt,
                successful: fr.wasSuccessful,
                notModified: fr.wasNotModified,
                httpStatus: fr.httpStatus,
                entriesCreated: fr.entriesCreated,
                errorClass: fr.errorClass,
                errorMessage: fr.errorMessage,
            })
            .from(fs)
            .innerJoin(
                fr,
                inArray(
                    fr.id,
                    db
                        .select({ id: history.id })
                        .from(history)
                        .where(eq(history.feedId, fs.feedId))
                        .orderBy(desc(history.refreshedAt), desc(history.id))
                        .limit(10),
                ),
            )
            .where(where)
            .orderBy(desc(fr.refreshedAt), desc(fr.id));
    const managed = (
        rows: Awaited<ReturnType<typeof subscriptionRows>>,
        refreshes: Awaited<ReturnType<typeof recentRefreshes>>,
    ) => {
        const byFeed = new Map<
            number,
            Omit<(typeof refreshes)[number], 'feedId'>[]
        >();
        for (const { feedId, ...refresh } of refreshes) {
            byFeed.set(feedId, [...(byFeed.get(feedId) ?? []), refresh]);
        }
        return rows.map(({ faviconAssetHash, filterRulesJson, ...row }) => ({
            ...row,
            faviconUrl: feedFaviconUrl({
                feedId: row.feedId,
                upstreamUrl: row.faviconUrl,
                assetHash: faviconAssetHash,
            }),
            filterRules: parseStoredFilterRules(filterRulesJson),
            refreshes: byFeed.get(row.feedId) ?? [],
        }));
    };
    const subscriptions = (where: SQL | undefined) =>
        batch([subscriptionRows(where), recentRefreshes(where)]).pipe(
            Effect.map(([rows, refreshes]) => managed(rows, refreshes)),
        );

    /** Subscribes the user to the feeds matching `where`, unless already. */
    const insertSubscription = (
        userId: number,
        categoryId: number,
        now: number,
        where: SQL,
    ) =>
        db
            .insert(fs)
            .select(
                db
                    .select(
                        insertRow({
                            userId: value(userId),
                            feedId: f.id,
                            categoryId: c.id,
                            customFeedName: NULL,
                            filterRulesJson: NULL,
                            readThroughEntryId: NULL,
                            createdAt: value(now),
                            updatedAt: value(now),
                            filterRevision: value(0),
                            dismissedMovedUrl: NULL,
                            readThroughCount: value(0),
                        }),
                    )
                    .from(f)
                    .innerJoin(
                        c,
                        and(eq(c.userId, userId), eq(c.id, categoryId)),
                    )
                    .where(where),
            )
            .onConflictDoNothing()
            .returning({ feedId: fs.feedId });

    const subscribeDiscovered = Effect.fn('subscriptions.subscribe')(function* (
        input: DiscoveredFeedInput,
    ) {
        const { now, historyId, feedUrl } = input;
        const latestEntryAt = input.entries.reduce<number | null>(
            (latest, entry) =>
                latest === null
                    ? entry.publishedAt
                    : Math.max(latest, entry.publishedAt),
            null,
        );
        // Rows written after the feed insert only apply when this request
        // created the feed: its history row then exists, without a job.
        const createdHere = (feedId: SQL | typeof f.id) =>
            exists(
                db
                    .select({ one })
                    .from(history)
                    .where(
                        and(
                            eq(history.id, historyId),
                            eq(history.feedId, feedId),
                            isNull(history.jobId),
                        ),
                    ),
            );
        const entryStatements = [];
        for (const entry of input.entries) {
            entryStatements.push(
                db
                    .insert(e)
                    .select(
                        db
                            .select(
                                insertRow({
                                    id: entryIdSequence.nextId,
                                    feedId: f.id,
                                    deduplicationKey: value(
                                        entry.deduplicationKey,
                                    ),
                                    sourceId: value(entry.sourceId),
                                    title: value(entry.title),
                                    url: value(entry.url),
                                    author: value(entry.author),
                                    publishedAt: value(entry.publishedAt),
                                    sourceUpdatedAt: value(
                                        entry.sourceUpdatedAt,
                                    ),
                                    contentStatus: value(entry.content.type),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                    searchIndexedAt: NULL,
                                }),
                            )
                            .from(entryIdSequence)
                            .innerJoin(f, eq(f.feedUrl, feedUrl))
                            .where(
                                and(
                                    eq(entryIdSequence.singleton, 1),
                                    createdHere(f.id),
                                ),
                            ),
                    )
                    .onConflictDoNothing({
                        target: [e.feedId, e.deduplicationKey],
                    }),
            );
            if (entry.content.type !== 'stored') continue;
            const size = new TextEncoder().encode(
                entry.content.html,
            ).byteLength;
            if (size > MAX_CONTENT_BYTES) {
                return yield* new InvariantError({
                    operation: 'subscriptions.subscribe',
                });
            }
            entryStatements.push(
                db
                    .insert(ec)
                    .select(
                        db
                            .select(
                                insertRow({
                                    entryId: e.id,
                                    contentHtml: value(entry.content.html),
                                    contentHash: value(entry.content.hash),
                                    encodedSizeBytes: value(size),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(e)
                            .innerJoin(f, eq(f.id, e.feedId))
                            .where(
                                and(
                                    eq(f.feedUrl, feedUrl),
                                    eq(
                                        e.deduplicationKey,
                                        entry.deduplicationKey,
                                    ),
                                    createdHere(f.id),
                                ),
                            ),
                    )
                    .onConflictDoNothing({ target: ec.entryId }),
            );
        }

        const [, created, subscribed, , , , [feed]] = yield* batch([
            db
                .insert(f)
                .select(
                    db
                        .select(
                            insertRow({
                                id: feedIdSequence.nextId,
                                name: value(input.name),
                                feedUrl: value(feedUrl),
                                siteUrl: value(input.siteUrl),
                                faviconUrl: value(input.faviconUrl),
                                faviconIsDark: NULL,
                                faviconUpdatedAt: NULL,
                                etag: value(input.etag),
                                lastModified: value(input.lastModified),
                                isGone: value(0),
                                consecutiveFailures: value(0),
                                lastAttemptAt: NULL,
                                lastSuccessfulRefreshAt: NULL,
                                latestEntryAt: NULL,
                                nextRefreshAt: value(input.nextRefreshAt),
                                lastErrorClass: NULL,
                                lastErrorMessage: NULL,
                                createdAt: value(now),
                                updatedAt: value(now),
                                lastFailedRefreshAt: NULL,
                                consecutiveNotFoundFailures: value(0),
                                faviconAssetHash: NULL,
                                consecutiveUnchangedRefreshes: value(
                                    input.entries.length > 0 ? 0 : 1,
                                ),
                                publisherRefreshIntervalMs: value(
                                    input.publisherRefreshIntervalMs ?? null,
                                ),
                                entryWindowTruncated: value(0),
                                feedFaviconUrl: value(input.faviconUrl),
                                movedToUrl: NULL,
                                entryCount: value(0),
                            }),
                        )
                        .from(feedIdSequence)
                        .where(
                            and(
                                eq(feedIdSequence.singleton, 1),
                                categoryExists(input.userId, input.categoryId),
                            ),
                        ),
                )
                .onConflictDoNothing({ target: f.feedUrl }),
            db
                .insert(fr)
                .select(
                    db
                        .select(
                            insertRow({
                                id: value(historyId),
                                feedId: f.id,
                                jobId: NULL,
                                refreshedAt: value(now),
                                wasSuccessful: value(1),
                                wasNotModified: value(0),
                                httpStatus: value(input.httpStatus),
                                entriesSeen: value(input.entries.length),
                                entriesCreated: value(0),
                                entriesUpdated: value(0),
                                durationMs: value(input.durationMs),
                                errorClass: NULL,
                                errorMessage: NULL,
                                createdAt: value(now),
                            }),
                        )
                        .from(f)
                        // Only when the statement above inserted the feed.
                        .where(and(eq(f.feedUrl, feedUrl), sql`changes() = 1`)),
                )
                .returning({ id: fr.id }),
            insertSubscription(
                input.userId,
                input.categoryId,
                now,
                eq(f.feedUrl, feedUrl),
            ),
            db
                .update(f)
                .set({
                    lastAttemptAt: now,
                    lastSuccessfulRefreshAt: now,
                    latestEntryAt,
                    nextRefreshAt: input.nextRefreshAt,
                    publisherRefreshIntervalMs:
                        input.publisherRefreshIntervalMs ?? null,
                    consecutiveUnchangedRefreshes:
                        input.entries.length > 0 ? 0 : 1,
                    lastErrorClass: null,
                    lastErrorMessage: null,
                    updatedAt: now,
                })
                .where(and(eq(f.feedUrl, feedUrl), createdHere(f.id))),
            db
                .update(fr)
                .set({
                    entriesCreated: input.entries.length,
                    entriesUpdated: 0,
                })
                .where(and(eq(fr.id, historyId), isNull(fr.jobId))),
            db
                .insert(chartDailyRefreshes)
                .select(
                    db
                        .select(
                            insertRow({
                                feedId: fr.feedId,
                                dayStart: sql<number>`${fr.refreshedAt} - (${fr.refreshedAt} % 86400000)`,
                                attemptsCount: value(1),
                                successesCount: value(1),
                                failuresCount: value(0),
                                entriesCreatedCount: fr.entriesCreated,
                                createdAt: fr.refreshedAt,
                                updatedAt: fr.refreshedAt,
                            }),
                        )
                        .from(fr)
                        .where(and(eq(fr.id, historyId), isNull(fr.jobId))),
                )
                .onConflictDoUpdate({
                    target: [
                        chartDailyRefreshes.feedId,
                        chartDailyRefreshes.dayStart,
                    ],
                    set: {
                        attemptsCount: sql`${chartDailyRefreshes.attemptsCount} + 1`,
                        successesCount: sql`${chartDailyRefreshes.successesCount} + 1`,
                        entriesCreatedCount: sql`${chartDailyRefreshes.entriesCreatedCount} + excluded.entries_created_count`,
                        updatedAt: sql`excluded.updated_at`,
                    },
                }),
            db
                .select({ id: f.id })
                .from(f)
                .innerJoin(fs, eq(fs.feedId, f.id))
                .where(
                    and(eq(f.feedUrl, feedUrl), eq(fs.userId, input.userId)),
                ),
            ...entryStatements,
        ]);
        if (feed === undefined) return yield* new NotFound();
        return {
            feedId: feed.id,
            createdFeed: created.length === 1,
            createdSubscription: subscribed.length === 1,
        };
    });

    /**
     * An old and a new entry are the same article when they share a source
     * identity (GUID, else URL) or a link. Each condition is matched on its
     * own, so each uses an index: UNIQUE(feed_id, deduplication_key) and
     * entries_feed_url. One OR condition read every old entry per new entry.
     */
    const sameArticleIn = (feedId: number, entry: Entry, other: Entry) =>
        or(
            exists(
                db
                    .select({ one })
                    .from(other)
                    .where(
                        and(
                            eq(other.feedId, feedId),
                            eq(other.deduplicationKey, entry.deduplicationKey),
                        ),
                    ),
            ),
            and(
                isNotNull(entry.url),
                exists(
                    db
                        .select({ one })
                        .from(other)
                        .where(
                            and(
                                eq(other.feedId, feedId),
                                isNotNull(other.url),
                                eq(other.url, entry.url),
                            ),
                        ),
                ),
            ),
        );

    /**
     * Moves a subscription's state to another feed, in one batch:
     *
     * 1. Each new entry that matches old entries takes their read, starred
     *    and archived state. State the user already set on the new entry
     *    wins.
     * 2. Optionally, unmatched new entries published before a cutoff are
     *    marked read, so a fuller new feed does not bring back old articles
     *    as unread.
     * 3. The old subscription is deleted, unless it has a starred entry with
     *    no match in the new feed. Deleting it would delete that star.
     * 4. The old feed is deleted when nobody else follows it.
     */
    const moveSubscriptionState = Effect.fn('subscriptions.move')(function* (
        input: MoveSubscriptionStateInput,
    ) {
        const { userId, oldFeedId, newFeedId } = input;
        const now = yield* Clock.currentTimeMillis;
        // Subquery columns need distinct names; both IDs are "id".
        const pairIds = {
            newId: sql<number>`${n.id}`.as('new_id'),
            oldId: sql<number>`${o.id}`.as('old_id'),
        };
        const pairs = db
            .select(pairIds)
            .from(n)
            .innerJoin(
                o,
                and(
                    eq(o.feedId, oldFeedId),
                    eq(o.deduplicationKey, n.deduplicationKey),
                ),
            )
            .where(eq(n.feedId, newFeedId))
            .union(
                db
                    .select(pairIds)
                    .from(n)
                    .innerJoin(
                        o,
                        and(
                            eq(o.feedId, oldFeedId),
                            isNotNull(o.url),
                            eq(o.url, n.url),
                        ),
                    )
                    .where(and(eq(n.feedId, newFeedId), isNotNull(n.url))),
            )
            .as('pairs');
        const moved = db
            .select({
                entryId: pairs.newId,
                wasRead: sql<number>`MAX(CASE
                    WHEN ${oi.readOverride} IS NOT NULL THEN ${oi.readOverride}
                    WHEN ${ofs.readThroughEntryId} IS NOT NULL
                        AND ${o.id} <= ${ofs.readThroughEntryId} THEN 1
                    ELSE 0 END)`.as('was_read'),
                readChangedAt: max(oi.readChangedAt).as('read_changed_at'),
                starredAt: max(oi.starredAt).as('starred_at'),
                archivedAt: max(oi.archivedAt).as('archived_at'),
            })
            .from(pairs)
            .innerJoin(o, eq(o.id, pairs.oldId))
            .innerJoin(
                ofs,
                and(eq(ofs.userId, userId), eq(ofs.feedId, o.feedId)),
            )
            .leftJoin(oi, and(eq(oi.userId, ofs.userId), eq(oi.entryId, o.id)))
            .groupBy(sql`${pairs.newId}`)
            .as('moved');
        const movedRead = sql`${moved.wasRead} = 1`;
        const moveState = db
            .insert(ei)
            .select(
                db
                    .select(
                        insertRow({
                            userId: value(userId),
                            feedId: value(newFeedId),
                            entryId: moved.entryId,
                            readOverride: sql`CASE WHEN ${movedRead} THEN 1 END`,
                            readChangedAt: sql`CASE WHEN ${movedRead}
                            THEN COALESCE(${moved.readChangedAt}, ${now}) END`,
                            starredAt: moved.starredAt,
                            archivedAt: moved.archivedAt,
                            filteredAt: NULL,
                            createdAt: value(now),
                            updatedAt: value(now),
                        }),
                    )
                    .from(moved)
                    .where(
                        or(
                            movedRead,
                            isNotNull(moved.starredAt),
                            isNotNull(moved.archivedAt),
                        ),
                    ),
            )
            .onConflictDoUpdate({
                target: [ei.userId, ei.entryId],
                set: {
                    readChangedAt: sql`CASE WHEN ${ei.readOverride} IS NULL
                        THEN excluded.read_changed_at
                        ELSE ${ei.readChangedAt} END`,
                    readOverride: sql`COALESCE(${ei.readOverride}, excluded.read_override)`,
                    starredAt: sql`COALESCE(${ei.starredAt}, excluded.starred_at)`,
                    archivedAt: sql`COALESCE(${ei.archivedAt}, excluded.archived_at)`,
                    updatedAt: sql`MAX(${ei.updatedAt}, excluded.updated_at)`,
                },
            });
        const cutoff = input.readUnmatchedPublishedThrough;
        const readUnmatched = db
            .insert(ei)
            .select(
                db
                    .select(
                        insertRow({
                            userId: value(userId),
                            feedId: n.feedId,
                            entryId: n.id,
                            readOverride: value(1),
                            readChangedAt: value(now),
                            starredAt: NULL,
                            archivedAt: NULL,
                            filteredAt: NULL,
                            createdAt: value(now),
                            updatedAt: value(now),
                        }),
                    )
                    .from(n)
                    .where(
                        and(
                            eq(n.feedId, newFeedId),
                            // Without a cutoff this matches nothing, so the
                            // batch keeps one shape.
                            cutoff === null
                                ? sql`0`
                                : lte(n.publishedAt, cutoff),
                            sql`NOT ${sameArticleIn(oldFeedId, n, o)}`,
                        ),
                    ),
            )
            .onConflictDoNothing();
        const [, , , , kept] = yield* batch([
            moveState,
            readUnmatched,
            db.delete(fs).where(
                and(
                    ownedBy(userId, oldFeedId),
                    notExists(
                        db
                            .select({ one })
                            .from(oi)
                            .innerJoin(o, eq(o.id, oi.entryId))
                            .where(
                                and(
                                    eq(oi.userId, userId),
                                    eq(oi.feedId, oldFeedId),
                                    isNotNull(oi.starredAt),
                                    sql`NOT ${sameArticleIn(newFeedId, o, n)}`,
                                ),
                            ),
                    ),
                ),
            ),
            db
                .delete(f)
                .where(
                    and(
                        eq(f.id, oldFeedId),
                        notExists(
                            db
                                .select({ one })
                                .from(fs)
                                .where(eq(fs.feedId, oldFeedId)),
                        ),
                    ),
                ),
            db
                .select({ feedId: fs.feedId })
                .from(fs)
                .where(ownedBy(userId, oldFeedId)),
        ]);
        return { keptOldSubscription: kept.length > 0 };
    });

    return {
        listManagement: Effect.fn('subscriptions.listManagement')(function* (
            userId: number,
        ) {
            const owned = eq(fs.userId, userId);
            const [categoryRows, rows, refreshes] = yield* batch([
                categories(eq(c.userId, userId)),
                subscriptionRows(owned),
                recentRefreshes(owned),
            ]);
            return {
                categories: categoryRows,
                subscriptions: managed(rows, refreshes),
            };
        }),

        findSubscription: Effect.fn('subscriptions.find')(function* (
            userId: number,
            feedId: number,
        ) {
            const [subscription] = yield* subscriptions(
                ownedBy(userId, feedId),
            );
            if (subscription === undefined) return yield* new NotFound();
            return subscription;
        }),

        createCategory: Effect.fn('subscriptions.category.create')(function* (
            id: number,
            userId: number,
            name: string,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const [created] = yield* query(
                db
                    .insert(c)
                    .values({
                        id,
                        userId,
                        name,
                        createdAt: now,
                        updatedAt: now,
                    })
                    .onConflictDoNothing()
                    .returning({ id: c.id, name: c.name }),
            );
            if (created === undefined) {
                return yield* new SubscriptionConflict({
                    reason: 'category_name_exists',
                });
            }
            return { ...created, subscriptionCount: 0 };
        }),

        findOrCreateCategory: Effect.fn('subscriptions.category.findOrCreate')(
            function* (id: number, userId: number, name: string) {
                const now = yield* Clock.currentTimeMillis;
                const [, [category]] = yield* batch([
                    db
                        .insert(c)
                        .values({
                            id,
                            userId,
                            name,
                            createdAt: now,
                            updatedAt: now,
                        })
                        .onConflictDoNothing(),
                    categories(
                        and(
                            eq(c.userId, userId),
                            sql`${c.name} = ${name} COLLATE NOCASE`,
                        ),
                    ),
                ]);
                if (category === undefined) {
                    return yield* new InvariantError({
                        operation: 'subscriptions.category.findOrCreate',
                    });
                }
                return category;
            },
        ),

        updateCategory: Effect.fn('subscriptions.category.update')(function* (
            userId: number,
            categoryId: number,
            name: string,
        ) {
            const [duplicate] = yield* query(
                db
                    .select({ id: c.id })
                    .from(c)
                    .where(
                        and(
                            eq(c.userId, userId),
                            ne(c.id, categoryId),
                            sql`${c.name} = ${name} COLLATE NOCASE`,
                        ),
                    )
                    .limit(1),
            );
            if (duplicate !== undefined) {
                return yield* new SubscriptionConflict({
                    reason: 'category_name_exists',
                });
            }
            const now = yield* Clock.currentTimeMillis;
            const owned = and(eq(c.userId, userId), eq(c.id, categoryId));
            const [, [category]] = yield* batch([
                db.update(c).set({ name, updatedAt: now }).where(owned),
                categories(owned),
            ]);
            if (category === undefined) return yield* new NotFound();
            return category;
        }),

        deleteCategory: Effect.fn('subscriptions.category.delete')(function* (
            userId: number,
            categoryId: number,
        ) {
            const owned = and(eq(c.userId, userId), eq(c.id, categoryId));
            const [category] = yield* query(categories(owned));
            if (category === undefined) return yield* new NotFound();
            const inUse = new SubscriptionConflict({
                reason: 'category_in_use',
            });
            if (category.subscriptionCount > 0) return yield* inUse;
            const deleted = yield* query(
                db
                    .delete(c)
                    .where(
                        and(
                            owned,
                            notExists(
                                db
                                    .select({ one })
                                    .from(fs)
                                    .where(
                                        and(
                                            eq(fs.userId, userId),
                                            eq(fs.categoryId, categoryId),
                                        ),
                                    ),
                            ),
                        ),
                    )
                    .returning({ id: c.id }),
            );
            if (deleted.length === 0) return yield* inUse;
        }),

        findSubscriptionSummary: Effect.fn('subscriptions.findSummary')(
            function* (userId: number, feedId: number) {
                const [summary] = yield* query(
                    db
                        .select({
                            feedId: fs.feedId,
                            categoryId: fs.categoryId,
                            categoryName: c.name,
                            feedName: f.name,
                            customFeedName: fs.customFeedName,
                        })
                        .from(fs)
                        .innerJoin(f, eq(f.id, fs.feedId))
                        .innerJoin(c, categoryJoin)
                        .where(ownedBy(userId, feedId)),
                );
                return summary === undefined ? null : summary;
            },
        ),

        findFeedByUrl: Effect.fn('subscriptions.feed.findByUrl')(function* (
            feedUrl: string,
        ) {
            const [feed] = yield* query(
                db.select({ id: f.id }).from(f).where(eq(f.feedUrl, feedUrl)),
            );
            return feed === undefined ? null : feed.id;
        }),

        /** True when it subscribed, false when the user already was. */
        subscribeExisting: Effect.fn('subscriptions.subscribeExisting')(
            function* (userId: number, feedId: number, categoryId: number) {
                const now = yield* Clock.currentTimeMillis;
                const [created, existing] = yield* batch([
                    insertSubscription(
                        userId,
                        categoryId,
                        now,
                        eq(f.id, feedId),
                    ),
                    db
                        .select({ feedId: fs.feedId })
                        .from(fs)
                        .where(ownedBy(userId, feedId)),
                ]);
                if (created.length === 1) return true;
                if (existing.length === 1) return false;
                return yield* new NotFound();
            },
        ),

        subscribeDiscovered,

        updateSubscription: Effect.fn('subscriptions.update')(function* (
            userId: number,
            feedId: number,
            categoryId: number,
            customFeedName: string | null,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const updated = yield* query(
                db
                    .update(fs)
                    .set({ categoryId, customFeedName, updatedAt: now })
                    .where(
                        and(
                            ownedBy(userId, feedId),
                            categoryExists(userId, categoryId),
                        ),
                    )
                    .returning({ feedId: fs.feedId }),
            );
            if (updated.length !== 1) return yield* new NotFound();
        }),

        unsubscribe: Effect.fn('subscriptions.unsubscribe')(function* (
            userId: number,
            feedId: number,
        ) {
            const [deleted] = yield* batch([
                db
                    .delete(fs)
                    .where(ownedBy(userId, feedId))
                    .returning({ feedId: fs.feedId }),
                db
                    .delete(f)
                    .where(
                        and(
                            eq(f.id, feedId),
                            notExists(
                                db
                                    .select({ one })
                                    .from(fs)
                                    .where(eq(fs.feedId, feedId)),
                            ),
                        ),
                    ),
            ]);
            if (deleted.length === 0) return yield* new NotFound();
        }),

        moveSubscriptionState,

        dismissMovedFeed: Effect.fn('subscriptions.dismissMoved')(function* (
            userId: number,
            feedId: number,
            movedToUrl: string,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const updated = yield* query(
                db
                    .update(fs)
                    .set({
                        dismissedMovedUrl: movedToUrl,
                        updatedAt: sql`MAX(${fs.updatedAt}, ${now})`,
                    })
                    .where(ownedBy(userId, feedId))
                    .returning({ feedId: fs.feedId }),
            );
            if (updated.length === 0) return yield* new NotFound();
        }),

        /** The feed's entry count and newest ID, and the filter revision. */
        filterEntryWindow: Effect.fn('subscriptions.filter.window')(function* (
            userId: number,
            feedId: number,
        ) {
            const [[window], [subscription]] = yield* batch([
                db
                    .select({ total: count(), throughId: max(e.id) })
                    .from(e)
                    .where(eq(e.feedId, feedId)),
                db
                    .select({ filterRevision: fs.filterRevision })
                    .from(fs)
                    .where(ownedBy(userId, feedId)),
            ]);
            if (subscription === undefined) return yield* new NotFound();
            return {
                total: window?.total ?? 0,
                throughId: window?.throughId ?? null,
                filterRevision: subscription.filterRevision,
            };
        }),

        listFilterCandidates: Effect.fn('subscriptions.filter.candidates')(
            function* (
                userId: number,
                feedId: number,
                afterId: number,
                throughId: number,
                limit: number,
                includeContent: boolean,
            ) {
                return yield* query(
                    db
                        .select({
                            id: e.id,
                            title: e.title,
                            author: e.author,
                            contentHtml: includeContent
                                ? ec.contentHtml
                                : sql<string | null>`NULL`,
                        })
                        .from(fs)
                        .innerJoin(e, eq(e.feedId, fs.feedId))
                        .leftJoin(ec, eq(ec.entryId, e.id))
                        .where(
                            and(
                                ownedBy(userId, feedId),
                                gt(e.id, afterId),
                                lte(e.id, throughId),
                            ),
                        )
                        .orderBy(e.id)
                        .limit(Math.max(1, Math.min(100, Math.trunc(limit)))),
                );
            },
        ),

        /**
         * Saves new filter rules with the entries they match, in one batch.
         * Every statement only applies while the subscription is still at
         * `expectedFilterRevision` and the feed has no entry after
         * `throughId`; otherwise the rebuild is stale.
         */
        updateSubscriptionWithFilterRebuild: Effect.fn(
            'subscriptions.filter.commit',
        )(function* (
            userId: number,
            feedId: number,
            categoryId: number,
            customFeedName: string | null,
            rules: SubscriptionFilterRules,
            expectedFilterRevision: number,
            throughId: number,
            matchedEntryIds: readonly number[],
        ) {
            const now = yield* Clock.currentTimeMillis;
            const noNewerEntries = notExists(
                db
                    .select({ one })
                    .from(n)
                    .where(and(eq(n.feedId, feedId), gt(n.id, throughId))),
            );
            const unchanged = exists(
                db
                    .select({ one })
                    .from(ofs)
                    .where(
                        and(
                            eq(ofs.userId, userId),
                            eq(ofs.feedId, feedId),
                            eq(ofs.filterRevision, expectedFilterRevision),
                            categoryExists(userId, categoryId),
                            noNewerEntries,
                        ),
                    ),
            );
            const rebuilt = and(
                eq(ei.userId, userId),
                eq(ei.feedId, feedId),
                lte(ei.entryId, throughId),
                isNotNull(ei.filteredAt),
                unchanged,
            );
            const [, , , updated] = yield* batch([
                db
                    .delete(ei)
                    .where(
                        and(
                            rebuilt,
                            isNull(ei.readOverride),
                            isNull(ei.starredAt),
                            isNull(ei.archivedAt),
                        ),
                    ),
                db
                    .update(ei)
                    .set({ filteredAt: null, updatedAt: now })
                    .where(rebuilt),
                db
                    .insert(ei)
                    .select(
                        db
                            .select(
                                insertRow({
                                    userId: value(userId),
                                    feedId: e.feedId,
                                    entryId: e.id,
                                    readOverride: NULL,
                                    readChangedAt: NULL,
                                    starredAt: NULL,
                                    archivedAt: NULL,
                                    filteredAt: value(now),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(e)
                            .where(
                                and(
                                    inIds(e.id, matchedEntryIds),
                                    eq(e.feedId, feedId),
                                    unchanged,
                                ),
                            ),
                    )
                    .onConflictDoUpdate({
                        target: [ei.userId, ei.entryId],
                        set: {
                            filteredAt: sql`excluded.filtered_at`,
                            updatedAt: sql`excluded.updated_at`,
                        },
                    }),
                db
                    .update(fs)
                    .set({
                        categoryId,
                        customFeedName,
                        filterRulesJson: serializeFilterRules(rules),
                        filterRevision: sql`${fs.filterRevision} + 1`,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            ownedBy(userId, feedId),
                            eq(fs.filterRevision, expectedFilterRevision),
                            categoryExists(userId, categoryId),
                            noNewerEntries,
                        ),
                    )
                    .returning({ feedId: fs.feedId }),
            ]);
            if (updated.length === 1) return;

            const [[subscription], [category], [newer]] = yield* batch([
                db
                    .select({ filterRevision: fs.filterRevision })
                    .from(fs)
                    .where(ownedBy(userId, feedId)),
                db
                    .select({ id: c.id })
                    .from(c)
                    .where(and(eq(c.userId, userId), eq(c.id, categoryId))),
                db
                    .select({ id: e.id })
                    .from(e)
                    .where(and(eq(e.feedId, feedId), gt(e.id, throughId)))
                    .limit(1),
            ]);
            if (subscription === undefined || category === undefined) {
                return yield* new NotFound();
            }
            if (
                newer !== undefined ||
                subscription.filterRevision !== expectedFilterRevision
            ) {
                return yield* new SubscriptionConflict({
                    reason: 'filter_rebuild_stale',
                });
            }
            return yield* new InvariantError({
                operation: 'subscriptions.filter.commit',
            });
        }),
    };
});

export class SubscriptionRepository extends Context.Service<SubscriptionRepository>()(
    'larafeed/SubscriptionRepository',
    { make },
) {
    static readonly layer = Layer.effect(SubscriptionRepository, make);
}
