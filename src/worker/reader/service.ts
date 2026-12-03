import type {
    ReaderEntry,
    ReaderEntryDetail,
    ReaderFilter,
    ReaderOrder,
} from '@shared/schemas/reader';
import {
    and,
    asc,
    count,
    desc,
    eq,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    max,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import { alias } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import {
    Database,
    type Db,
    inIds,
    insertRow,
    NULL,
    value,
} from '../db/database';
import {
    chartDailyActivity,
    entries,
    entryContents,
    entryInteractions,
    feedSubscriptions,
    feeds,
    subscriptionCategories,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { feedFaviconUrl } from '../favicons/assets';
import { rewriteArticleImageUrls } from '../images/article';

export type ReaderEntryScope =
    | { readonly type: 'all' }
    | { readonly type: 'feed'; readonly id: number }
    | { readonly type: 'category'; readonly id: number };

export interface ReaderEntryCursor {
    readonly orderValue: number;
    readonly id: number;
}

export interface ReaderEntryQuery {
    readonly scope: ReaderEntryScope;
    readonly filter: ReaderFilter;
    readonly orderBy: ReaderOrder;
    readonly cursor: ReaderEntryCursor | null;
    readonly pageSize: number;
    /**
     * Optional bounds in epoch milliseconds on the order column: inclusive
     * `from`, exclusive `to`. The total counts only entries inside them.
     */
    readonly range?: {
        readonly from?: number;
        readonly to?: number;
    };
}

export interface ReaderSearchQuery {
    /** An FTS5 query string; build it with `toFtsQuery`. */
    readonly match: string;
    readonly scope: ReaderEntryScope;
    readonly filter: ReaderFilter;
    readonly range?: ReaderEntryQuery['range'];
    readonly limit: number;
    readonly offset: number;
}

const e = entries;
const f = feeds;
const fs = feedSubscriptions;
const ei = entryInteractions;
// The per-feed page subquery's own entries and interactions.
const pe = alias(entries, 'pe');
const pei = alias(entryInteractions, 'pei');
type EntryTable = typeof e | typeof pe;
type InteractionTable = typeof ei | typeof pei;

/**
 * A subscription's visible and unread entry counts: the feed's stored
 * entry count minus the subscription's filtered, or read, interaction rows.
 */
const ci = alias(entryInteractions, 'ci');
export const subscriptionTotalCount = sql<number>`${f.entryCount} - COUNT(${ci.filteredAt})`;
export const subscriptionUnreadCount = sql<number>`${f.entryCount}
    - COUNT(COALESCE(${ci.readAt}, ${ci.filteredAt}))`;
/** The join that subscriptionTotalCount and subscriptionUnreadCount read. */
export const countedInteractions = {
    table: ci,
    on: and(eq(ci.userId, fs.userId), eq(ci.feedId, fs.feedId)),
};
export const subscriptionCounts = (db: Db, where: SQL | undefined) =>
    db
        .select({
            feedId: fs.feedId,
            categoryId: fs.categoryId,
            totalCount: subscriptionTotalCount.as('total_count'),
            unreadCount: subscriptionUnreadCount.as('unread_count'),
        })
        .from(fs)
        .innerJoin(f, eq(f.id, fs.feedId))
        .leftJoin(ci, countedInteractions.on)
        .where(where)
        .groupBy(fs.userId, fs.feedId)
        .as('counts');

const subscribed = (userId: number) =>
    and(eq(fs.feedId, e.feedId), eq(fs.userId, userId));
const ownInteraction = and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id));

const bool = (value: SQL) => value.mapWith((raw) => raw === 1);
const entryFields = {
    id: e.id,
    feedId: e.feedId,
    title: e.title,
    url: e.url,
    author: e.author,
    publishedAt: e.publishedAt,
    createdAt: e.createdAt,
    feedName: f.name,
    customFeedName: fs.customFeedName,
    faviconUrl: f.faviconUrl,
    faviconAssetHash: f.faviconAssetHash,
    faviconIsDark: f.faviconIsDark,
    read: bool(sql`${ei.readAt} IS NOT NULL`),
    starred: bool(sql`${ei.starredAt} IS NOT NULL`),
    archived: bool(sql`${ei.archivedAt} IS NOT NULL`),
};
type EntryRow = SelectResultFields<typeof entryFields>;

const toEntry = ({ faviconAssetHash, ...row }: EntryRow): ReaderEntry => ({
    ...row,
    faviconUrl: feedFaviconUrl({
        feedId: row.feedId,
        upstreamUrl: row.faviconUrl,
        assetHash: faviconAssetHash,
    }),
});

const scopeWhere = (scope: ReaderEntryScope, userId: number) => {
    switch (scope.type) {
        case 'feed':
            return and(eq(fs.userId, userId), eq(e.feedId, scope.id));
        case 'category':
            return and(eq(fs.userId, userId), eq(fs.categoryId, scope.id));
        case 'all':
            return eq(fs.userId, userId);
    }
};
/** The same scope as `scopeWhere`, over `fs` only. */
export const subscriptionScopeWhere = (
    scope: ReaderEntryScope,
    userId: number,
) =>
    scope.type === 'feed'
        ? and(eq(fs.userId, userId), eq(fs.feedId, scope.id))
        : scopeWhere(scope, userId);

const filterWhere = (
    filter: ReaderFilter,
    interaction: InteractionTable = ei,
): SQL | undefined => {
    switch (filter) {
        case 'unread':
            return isNull(interaction.readAt);
        case 'read':
            return isNotNull(interaction.readAt);
        case 'favorites':
            return isNotNull(interaction.starredAt);
        case 'all':
            return undefined;
    }
};
const orderColumnOf = (orderBy: ReaderOrder, entry: EntryTable = e) =>
    orderBy === 'created_at' ? entry.createdAt : entry.publishedAt;
const rangeWhere = (
    orderBy: ReaderOrder,
    range: ReaderEntryQuery['range'],
    entry: EntryTable = e,
) => {
    const column = orderColumnOf(orderBy, entry);
    return and(
        range?.from === undefined ? undefined : gte(column, range.from),
        range?.to === undefined ? undefined : lt(column, range.to),
    );
};
// Keyset pagination: an OFFSET shifts when reads or new arrivals change the
// filtered set, skipping or repeating entries.
const cursorWhere = (query: ReaderEntryQuery, entry: EntryTable = e) => {
    if (query.cursor === null) return undefined;
    const column = orderColumnOf(query.orderBy, entry);
    const { orderValue, id } = query.cursor;
    return or(
        lt(column, orderValue),
        and(eq(column, orderValue), lt(entry.id, id)),
    );
};
const orderOf = (orderBy: ReaderOrder, entry: EntryTable = e) => [
    desc(orderColumnOf(orderBy, entry)),
    desc(entry.id),
];

/**
 * How a page of entries is read. Each plan returns the same rows; they
 * differ in which index drives the query, so a page reads close to one
 * page of entries instead of every entry in the scope.
 *
 * - `feed`: one feed's ordering index.
 * - `starred`: the user's starred interactions, which are few.
 * - `global`: the global ordering index, in order, stopping after one page.
 * - `perFeed`: each feed's ordering index, at most one page per feed, then
 *   a sort. A scope with few feeds would otherwise walk the global index
 *   past every other feed's entries.
 */
type EntryListPlan = 'feed' | 'starred' | 'global' | 'perFeed';

// Scopes with at most this many subscriptions use the `perFeed` plan.
const PER_FEED_PLAN_MAX_FEEDS = 16;
// Entry IDs per statement for bulk changes, which D1 bounds in size.
const BULK_ENTRIES_PER_BATCH = 500;
const UTC_DAY_MS = 24 * 60 * 60_000;

const chunks = <A>(values: readonly A[], size: number): A[][] => {
    const result: A[][] = [];
    for (let start = 0; start < values.length; start += size) {
        result.push(values.slice(start, start + size));
    }
    return result;
};

interface ReaderOptions {
    // When the image proxy is disabled, article images keep their source URLs.
    readonly proxyImages: boolean;
}

const make = ({ proxyImages }: ReaderOptions) =>
    Effect.gen(function* () {
        const { db, query, batch } = yield* Database;

        const entryListPlan = (userId: number, entryQuery: ReaderEntryQuery) =>
            Effect.gen(function* () {
                if (entryQuery.filter === 'favorites')
                    return 'starred' as const;
                if (entryQuery.scope.type === 'feed') return 'feed' as const;
                const scoped = db
                    .select({ feedId: fs.feedId })
                    .from(fs)
                    .where(
                        and(
                            eq(fs.userId, userId),
                            entryQuery.scope.type === 'category'
                                ? eq(fs.categoryId, entryQuery.scope.id)
                                : undefined,
                        ),
                    )
                    .limit(PER_FEED_PLAN_MAX_FEEDS + 1)
                    .as('scoped');
                const [row] = yield* query(
                    db.select({ total: count() }).from(scoped),
                );
                return (row?.total ?? 0) > PER_FEED_PLAN_MAX_FEEDS
                    ? ('global' as const)
                    : ('perFeed' as const);
            });

        /** The page query of an entry list: one row more than the page size. */
        const entryPage = (
            userId: number,
            entryQuery: ReaderEntryQuery,
            plan: EntryListPlan,
        ) => {
            const limit = entryQuery.pageSize + 1;
            const visible = and(
                isNull(ei.filteredAt),
                filterWhere(entryQuery.filter),
                rangeWhere(entryQuery.orderBy, entryQuery.range),
                cursorWhere(entryQuery),
            );
            const scope = scopeWhere(entryQuery.scope, userId);
            const order = orderOf(entryQuery.orderBy);
            switch (plan) {
                case 'feed':
                    return db
                        .select(entryFields)
                        .from(e)
                        .innerJoin(fs, eq(fs.feedId, e.feedId))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .where(and(scope, visible))
                        .orderBy(...order)
                        .limit(limit);
                case 'global':
                    // CROSS JOIN keeps entries as the outer loop, so SQLite reads
                    // the global ordering index in order and stops after one page.
                    return db
                        .select(entryFields)
                        .from(e)
                        .crossJoin(fs)
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .where(and(eq(fs.feedId, e.feedId), scope, visible))
                        .orderBy(...order)
                        .limit(limit);
                case 'starred':
                    return db
                        .select(entryFields)
                        .from(ei)
                        .crossJoin(e)
                        .crossJoin(fs)
                        .innerJoin(f, eq(f.id, e.feedId))
                        .where(
                            and(
                                eq(e.id, ei.entryId),
                                eq(fs.userId, ei.userId),
                                eq(fs.feedId, ei.feedId),
                                eq(ei.userId, userId),
                                isNotNull(ei.starredAt),
                                scope,
                                visible,
                            ),
                        )
                        .orderBy(...order)
                        .limit(limit);
                case 'perFeed': {
                    const pe = alias(entries, 'pe');
                    const pei = alias(entryInteractions, 'pei');
                    const feedPage = db
                        .select({ id: pe.id })
                        .from(pe)
                        .leftJoin(
                            pei,
                            and(
                                eq(pei.userId, fs.userId),
                                eq(pei.entryId, pe.id),
                            ),
                        )
                        .where(
                            and(
                                eq(pe.feedId, fs.feedId),
                                isNull(pei.filteredAt),
                                filterWhere(entryQuery.filter, pei),
                                rangeWhere(
                                    entryQuery.orderBy,
                                    entryQuery.range,
                                    pe,
                                ),
                                cursorWhere(entryQuery, pe),
                            ),
                        )
                        .orderBy(...orderOf(entryQuery.orderBy, pe))
                        .limit(limit);
                    return db
                        .select(entryFields)
                        .from(fs)
                        .innerJoin(e, inArray(e.id, feedPage))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .where(scope)
                        .orderBy(...order)
                        .limit(limit);
                }
            }
        };

        /**
         * The number of entries in the scope, for the first page. Without a
         * range it adds up the stored per-subscription counts, or counts the
         * starred interactions, instead of reading every entry.
         */
        const entryTotal = (userId: number, entryQuery: ReaderEntryQuery) => {
            if (entryQuery.range !== undefined) {
                // The reader asks for a range to count recent arrivals, which
                // the ingestion-time indexes find directly.
                return db
                    .select({ total: count() })
                    .from(e)
                    .innerJoin(fs, eq(fs.feedId, e.feedId))
                    .leftJoin(ei, ownInteraction)
                    .where(
                        and(
                            scopeWhere(entryQuery.scope, userId),
                            isNull(ei.filteredAt),
                            filterWhere(entryQuery.filter),
                            rangeWhere(entryQuery.orderBy, entryQuery.range),
                        ),
                    );
            }
            const scope = subscriptionScopeWhere(entryQuery.scope, userId);
            if (entryQuery.filter === 'favorites') {
                return db
                    .select({ total: count() })
                    .from(ei)
                    .crossJoin(fs)
                    .where(
                        and(
                            eq(fs.userId, ei.userId),
                            eq(fs.feedId, ei.feedId),
                            eq(ei.userId, userId),
                            isNotNull(ei.starredAt),
                            isNull(ei.filteredAt),
                            scope,
                        ),
                    );
            }
            const counts = subscriptionCounts(db, scope);
            const column =
                entryQuery.filter === 'unread'
                    ? counts.unreadCount
                    : entryQuery.filter === 'read'
                      ? sql`${counts.totalCount} - ${counts.unreadCount}`
                      : counts.totalCount;
            return db
                .select({ total: sql<number>`COALESCE(SUM(${column}), 0)` })
                .from(counts);
        };

        const pageOf = (
            entryQuery: ReaderEntryQuery,
            rows: readonly EntryRow[],
        ) => {
            const hasMore = rows.length > entryQuery.pageSize;
            const page = (
                hasMore ? rows.slice(0, entryQuery.pageSize) : rows
            ).map(toEntry);
            const last = page.at(-1);
            return {
                entries: page,
                nextCursor:
                    hasMore && last !== undefined
                        ? `${entryQuery.orderBy === 'created_at' ? last.createdAt : last.publishedAt}:${last.id}`
                        : null,
            };
        };

        const listEntries = Effect.fn('reader.entries.list')(function* (
            userId: number,
            entryQuery: ReaderEntryQuery,
        ) {
            const plan = yield* entryListPlan(userId, entryQuery);
            const [[total], rows] = yield* batch([
                entryTotal(userId, entryQuery),
                entryPage(userId, entryQuery, plan),
            ]);
            return {
                total: total?.total ?? 0,
                ...pageOf(entryQuery, rows),
            };
        });

        const listInteractions = (
            userId: number,
            entryIds: readonly number[],
        ) =>
            db
                .select({
                    entryId: e.id,
                    feedId: e.feedId,
                    read: bool(sql`${ei.readAt} IS NOT NULL`),
                    readChangedAt: ei.readAt,
                    starred: bool(sql`${ei.starredAt} IS NOT NULL`),
                    starredAt: ei.starredAt,
                    archived: bool(sql`${ei.archivedAt} IS NOT NULL`),
                    archivedAt: ei.archivedAt,
                })
                .from(e)
                .innerJoin(fs, subscribed(userId))
                .leftJoin(ei, ownInteraction)
                .where(and(inIds(e.id, entryIds), isNull(ei.filteredAt)));

        type Flag = 'read' | 'starred' | 'archived';
        type Changes = { readonly [F in Flag]?: boolean };
        const columnOf = {
            read: 'readAt',
            starred: 'starredAt',
            archived: 'archivedAt',
        } as const;
        type Activity = 'markedRead' | 'markedUnread' | 'saved' | 'unsaved';
        const activityOf = (flag: Flag, desired: boolean): Activity | null => {
            if (flag === 'read') return desired ? 'markedRead' : 'markedUnread';
            if (flag === 'starred') return desired ? 'saved' : 'unsaved';
            return null;
        };

        /** Adds the entries matching `where` to today's chart activity. */
        const recordActivity = (
            userId: number,
            now: number,
            activity: Activity,
            where: SQL | undefined,
        ) => {
            const a = chartDailyActivity;
            const counted = (name: Activity) =>
                name === activity ? sql<number>`COUNT(*)` : value(0);
            return db
                .insert(a)
                .select(
                    db
                        .select(
                            insertRow({
                                userId: value(userId),
                                feedId: e.feedId,
                                dayStart: value(now - (now % UTC_DAY_MS)),
                                markedReadCount: counted('markedRead'),
                                markedUnreadCount: counted('markedUnread'),
                                savedCount: counted('saved'),
                                unsavedCount: counted('unsaved'),
                                createdAt: value(now),
                                updatedAt: value(now),
                            }),
                        )
                        .from(e)
                        .innerJoin(fs, subscribed(userId))
                        .leftJoin(ei, ownInteraction)
                        .where(and(where, isNull(ei.filteredAt)))
                        .groupBy(e.feedId),
                )
                .onConflictDoUpdate({
                    target: [a.userId, a.feedId, a.dayStart],
                    set: {
                        markedReadCount: sql`${a.markedReadCount} + excluded.marked_read_count`,
                        markedUnreadCount: sql`${a.markedUnreadCount} + excluded.marked_unread_count`,
                        savedCount: sql`${a.savedCount} + excluded.saved_count`,
                        unsavedCount: sql`${a.unsavedCount} + excluded.unsaved_count`,
                        updatedAt: sql`excluded.updated_at`,
                    },
                });
        };

        /** Sets `flag` on the visible entries matching `where`. */
        const setFlag = (
            userId: number,
            now: number,
            flag: Flag,
            where: SQL | undefined,
        ) => {
            const column = columnOf[flag];
            const stamp = (name: typeof column) =>
                name === column ? value(now) : NULL;
            return db
                .insert(ei)
                .select(
                    db
                        .select(
                            insertRow({
                                userId: value(userId),
                                feedId: e.feedId,
                                entryId: e.id,
                                readAt: stamp('readAt'),
                                starredAt: stamp('starredAt'),
                                archivedAt: stamp('archivedAt'),
                                filteredAt: NULL,
                                createdAt: value(now),
                                updatedAt: value(now),
                            }),
                        )
                        .from(e)
                        .innerJoin(fs, subscribed(userId))
                        .leftJoin(ei, ownInteraction)
                        .where(and(where, isNull(ei.filteredAt))),
                )
                .onConflictDoUpdate({
                    target: [ei.userId, ei.entryId],
                    set: { [column]: now, updatedAt: now },
                });
        };

        /**
         * The statements that set or clear `flag` on `entryIds`: the chart
         * activity, counted before the change, then the change.
         */
        const change = (
            userId: number,
            now: number,
            entryIds: readonly number[],
            flag: Flag,
            desired: boolean,
        ) => {
            const column = columnOf[flag];
            const changed = and(
                inIds(e.id, entryIds),
                desired ? isNull(ei[column]) : isNotNull(ei[column]),
            );
            const activity = activityOf(flag, desired);
            return {
                activity:
                    activity === null
                        ? null
                        : recordActivity(userId, now, activity, changed),
                write: desired
                    ? setFlag(userId, now, flag, changed)
                    : db
                          .update(ei)
                          .set({ [column]: null, updatedAt: now })
                          .where(
                              and(
                                  eq(ei.userId, userId),
                                  inIds(ei.entryId, entryIds),
                                  isNotNull(ei[column]),
                                  isNull(ei.filteredAt),
                              ),
                          ),
            };
        };

        const setOne =
            (flag: Flag) =>
            (userId: number, entryId: number, desired: boolean) =>
                Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    const { activity, write } = change(
                        userId,
                        now,
                        [entryId],
                        flag,
                        desired,
                    );
                    const read = listInteractions(userId, [entryId]);
                    const [row] =
                        activity === null
                            ? (yield* batch([write, read]))[1]
                            : (yield* batch([activity, write, read]))[2];
                    if (row === undefined) return yield* new NotFound();
                    return row;
                });

        /**
         * Applies read, star, and archive changes to the visible entries
         * among `entryIds`, one D1 batch per chunk of IDs.
         */
        const changeEntries = Effect.fn('reader.entries.change')(function* (
            userId: number,
            entryIds: readonly number[],
            changes: Changes,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const flags = (Object.keys(columnOf) as Flag[]).flatMap((flag) => {
                const desired = changes[flag];
                return desired === undefined ? [] : [{ flag, desired }];
            });
            for (const ids of chunks(
                [...new Set(entryIds)],
                BULK_ENTRIES_PER_BATCH,
            )) {
                const [first, ...rest] = flags.flatMap(({ flag, desired }) => {
                    const { activity, write } = change(
                        userId,
                        now,
                        ids,
                        flag,
                        desired,
                    );
                    return activity === null ? [write] : [activity, write];
                });
                if (first !== undefined) yield* batch([first, ...rest]);
            }
        });

        /**
         * Marks every visible unread entry of the scope as read, and returns
         * each subscription's newest entry ID, the read-through point.
         */
        const markScopeRead = Effect.fn('reader.subscriptions.markRead')(
            function* (userId: number, scope: ReaderEntryScope) {
                const now = yield* Clock.currentTimeMillis;
                const unread = and(
                    scopeWhere(scope, userId),
                    isNull(ei.readAt),
                );
                const newest = db
                    .select({ id: max(e.id) })
                    .from(e)
                    .where(eq(e.feedId, fs.feedId));
                const [, , subscriptions] = yield* batch([
                    recordActivity(userId, now, 'markedRead', unread),
                    setFlag(userId, now, 'read', unread),
                    db
                        .select({
                            feedId: fs.feedId,
                            readThroughEntryId: sql<number | null>`(${newest})`,
                        })
                        .from(fs)
                        .where(subscriptionScopeWhere(scope, userId))
                        .orderBy(fs.feedId),
                ]);
                return subscriptions;
            },
        );

        return {
            listCategories: Effect.fn('reader.categories.list')(function* (
                userId: number,
            ) {
                const c = subscriptionCategories;
                const categories = yield* query(
                    db
                        .select({ id: c.id, name: c.name })
                        .from(c)
                        .where(eq(c.userId, userId))
                        .orderBy(sql`${c.name} COLLATE NOCASE`, asc(c.id)),
                );
                return { categories };
            }),

            listSubscriptions: Effect.fn('reader.subscriptions.list')(
                function* (userId: number) {
                    const rows = yield* query(
                        db
                            .select({
                                feedId: fs.feedId,
                                categoryId: fs.categoryId,
                                feedName: f.name,
                                customFeedName: fs.customFeedName,
                                faviconUrl: f.faviconUrl,
                                faviconAssetHash: f.faviconAssetHash,
                                faviconIsDark: f.faviconIsDark,
                                totalCount: subscriptionTotalCount,
                                unreadCount: subscriptionUnreadCount,
                            })
                            .from(fs)
                            .innerJoin(f, eq(f.id, fs.feedId))
                            .leftJoin(
                                ci,
                                and(
                                    eq(ci.userId, fs.userId),
                                    eq(ci.feedId, fs.feedId),
                                ),
                            )
                            .where(eq(fs.userId, userId))
                            .groupBy(fs.userId, fs.feedId)
                            .orderBy(
                                sql`COALESCE(${fs.customFeedName}, ${f.name}) COLLATE NOCASE`,
                                asc(fs.feedId),
                            ),
                    );
                    return {
                        subscriptions: rows.map(
                            ({ faviconAssetHash, ...row }) => ({
                                ...row,
                                faviconUrl: feedFaviconUrl({
                                    feedId: row.feedId,
                                    upstreamUrl: row.faviconUrl,
                                    assetHash: faviconAssetHash,
                                }),
                            }),
                        ),
                    };
                },
            ),

            getCounts: Effect.fn('reader.entries.counts')(function* (
                userId: number,
            ) {
                const counts = subscriptionCounts(db, eq(fs.userId, userId));
                const starred = db
                    .select({ total: count() })
                    .from(ei)
                    .where(
                        and(
                            eq(ei.userId, userId),
                            isNotNull(ei.starredAt),
                            isNull(ei.filteredAt),
                        ),
                    );
                const [row] = yield* query(
                    db
                        .select({
                            total: sql<number>`COALESCE(SUM(${counts.totalCount}), 0)`,
                            unread: sql<number>`COALESCE(SUM(${counts.unreadCount}), 0)`,
                            read: sql<number>`COALESCE(SUM(${counts.totalCount} - ${counts.unreadCount}), 0)`,
                            starred: sql<number>`(${starred})`,
                        })
                        .from(counts),
                );
                if (row === undefined) {
                    return yield* new InvariantError({
                        operation: 'reader.entries.counts',
                    });
                }
                return row;
            }),

            listEntries,

            /**
             * Counts the scope only for the first page. The reader keeps that
             * total while it loads more, and each count reads every entry.
             */
            listEntryPage: Effect.fn('reader.entries.page')(function* (
                userId: number,
                entryQuery: ReaderEntryQuery,
            ) {
                if (entryQuery.cursor === null) {
                    return yield* listEntries(userId, entryQuery);
                }
                const plan = yield* entryListPlan(userId, entryQuery);
                const rows = yield* query(entryPage(userId, entryQuery, plan));
                return { total: null, ...pageOf(entryQuery, rows) };
            }),

            searchEntries: Effect.fn('reader.entries.search')(function* (
                userId: number,
                search: ReaderSearchQuery,
            ) {
                // The full-text table drives the query. Ownership, filters, and
                // the date range then narrow its matches to this user's entries.
                const rows = yield* query(
                    db
                        .select({
                            ...entryFields,
                            snippet: sql<
                                string | null
                            >`snippet(entry_search, -1, '**', '**', '…', 32)`,
                        })
                        .from(sql`entry_search`)
                        .innerJoin(e, sql`${e.id} = entry_search.rowid`)
                        .innerJoin(fs, eq(fs.feedId, e.feedId))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .where(
                            and(
                                sql`entry_search MATCH ${search.match}`,
                                scopeWhere(search.scope, userId),
                                isNull(ei.filteredAt),
                                filterWhere(search.filter),
                                rangeWhere('published_at', search.range),
                            ),
                        )
                        // Weights: a match in the title counts most, then author.
                        .orderBy(
                            sql`bm25(entry_search, 5.0, 2.0, 1.0)`,
                            desc(e.id),
                        )
                        .limit(search.limit + 1)
                        .offset(search.offset),
                );
                return {
                    results: rows
                        .slice(0, search.limit)
                        .map(({ snippet, ...row }) => ({
                            ...toEntry(row),
                            snippet: snippet ?? '',
                        })),
                    hasMore: rows.length > search.limit,
                };
            }),

            /**
             * List rows for the given entries, without their content, in the
             * order of `entryIds`. Missing and filtered entries are left out.
             */
            listEntriesByIds: Effect.fn('reader.entries.byIds')(function* (
                userId: number,
                entryIds: readonly number[],
            ) {
                const unique = [...new Set(entryIds)];
                if (unique.length === 0) return [];
                const rows = yield* query(
                    db
                        .select(entryFields)
                        .from(e)
                        .innerJoin(fs, subscribed(userId))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .where(and(inIds(e.id, unique), isNull(ei.filteredAt))),
                );
                const byId = new Map(rows.map((row) => [row.id, toEntry(row)]));
                return unique.flatMap((id) => byId.get(id) ?? []);
            }),

            findEntry: Effect.fn('reader.entries.find')(function* (
                userId: number,
                entryId: number,
            ) {
                const [row] = yield* query(
                    db
                        .select({
                            ...entryFields,
                            contentHtml: entryContents.contentHtml,
                            readChangedAt: ei.readAt,
                            starredAt: ei.starredAt,
                            archivedAt: ei.archivedAt,
                        })
                        .from(e)
                        .innerJoin(fs, subscribed(userId))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, ownInteraction)
                        .leftJoin(
                            entryContents,
                            eq(entryContents.entryId, e.id),
                        )
                        .where(and(eq(e.id, entryId), isNull(ei.filteredAt))),
                );
                if (row === undefined) return yield* new NotFound();
                const entry: ReaderEntryDetail = {
                    ...toEntry(row),
                    contentHtml: row.contentHtml,
                    readChangedAt: row.readChangedAt,
                    starredAt: row.starredAt,
                    archivedAt: row.archivedAt,
                };
                if (entry.contentHtml === null || !proxyImages) return entry;
                const contentHtml = entry.contentHtml;
                return yield* Effect.tryPromise({
                    try: async () => ({
                        ...entry,
                        contentHtml: await rewriteArticleImageUrls(
                            entry.id,
                            contentHtml,
                            entry.url,
                        ),
                    }),
                    catch: () =>
                        new InvariantError({
                            operation: 'reader.entry.images',
                        }),
                });
            }),

            setRead: setOne('read'),
            setStarred: setOne('starred'),
            setArchived: setOne('archived'),
            changeEntries,

            advanceReadThrough: Effect.fn('reader.subscription.markRead')(
                function* (userId: number, feedId: number) {
                    const [row] = yield* markScopeRead(userId, {
                        type: 'feed',
                        id: feedId,
                    });
                    if (row === undefined) return yield* new NotFound();
                    return row;
                },
            ),
            /** Marks a category, or the whole library, as read in one batch. */
            advanceReadThroughScope: markScopeRead,

            /**
             * Applies read, star, and archive changes to many entries, then
             * returns the visible entries' resulting state in the order of
             * `entryIds`.
             */
            updateEntries: Effect.fn('reader.entries.update')(function* (
                userId: number,
                entryIds: readonly number[],
                changes: Changes,
            ) {
                yield* changeEntries(userId, entryIds, changes);
                const unique = [...new Set(entryIds)];
                const found = new Map(
                    (yield* Effect.forEach(
                        chunks(unique, BULK_ENTRIES_PER_BATCH),
                        (ids) => query(listInteractions(userId, ids)),
                    )).flatMap((rows) => rows.map((row) => [row.entryId, row])),
                );
                return {
                    updated: unique.flatMap((id) => found.get(id) ?? []),
                    notFound: unique.filter((id) => !found.has(id)),
                };
            }),
        };
    });

export type ReaderService = (typeof Reader)['Service'];

export class Reader extends Context.Service<Reader>()('larafeed/Reader', {
    make,
}) {
    static readonly layer = (options: ReaderOptions) =>
        Layer.effect(Reader, make(options));
}
