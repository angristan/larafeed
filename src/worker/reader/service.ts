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
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import { alias } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database, type Db, inIds } from '../db/database';
import {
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
import { makeLegacyWrites } from './legacy-writes';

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

const effectiveReadOf = (
    entry: EntryTable,
    interaction: InteractionTable,
) => sql<number>`CASE
    WHEN ${interaction.readOverride} IS NOT NULL THEN ${interaction.readOverride}
    WHEN ${fs.readThroughEntryId} IS NOT NULL AND ${entry.id} <= ${fs.readThroughEntryId} THEN 1
    ELSE 0 END`;
export const effectiveRead = effectiveReadOf(e, ei);

/**
 * A subscription's visible and unread entry counts, without reading the
 * feed's entries: feeds.entry_count and feed_subscriptions.read_through_count
 * corrected by the subscription's sparse entry_interactions rows.
 */
const ci = alias(entryInteractions, 'ci');
const watermark = sql`COALESCE(${fs.readThroughEntryId}, 0)`;
export const subscriptionTotalCount = sql<number>`${f.entryCount} - COALESCE(SUM(
    CASE WHEN ${ci.filteredAt} IS NOT NULL THEN 1 ELSE 0 END), 0)`;
export const subscriptionUnreadCount = sql<number>`${f.entryCount} - ${fs.readThroughCount}
    + COALESCE(SUM(CASE WHEN ${ci.entryId} IS NULL THEN 0 ELSE
        (CASE WHEN ${ci.filteredAt} IS NULL
            AND COALESCE(${ci.readOverride}, ${ci.entryId} <= ${watermark}) = 0
            THEN 1 ELSE 0 END)
        - (CASE WHEN ${ci.entryId} > ${watermark} THEN 1 ELSE 0 END)
    END), 0)`;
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
        .leftJoin(ci, and(eq(ci.userId, fs.userId), eq(ci.feedId, fs.feedId)))
        .where(where)
        .groupBy(fs.userId, fs.feedId)
        .as('counts');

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
    read: bool(sql`${effectiveRead}`),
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
    entry: EntryTable = e,
    interaction: InteractionTable = ei,
): SQL | undefined => {
    switch (filter) {
        case 'unread':
            return sql`${effectiveReadOf(entry, interaction)} = 0`;
        case 'read':
            return sql`${effectiveReadOf(entry, interaction)} = 1`;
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
        const { db, d1, query, batch } = yield* Database;
        const legacy = makeLegacyWrites(d1);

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
            const interaction = and(
                eq(ei.userId, fs.userId),
                eq(ei.entryId, e.id),
            );
            const order = orderOf(entryQuery.orderBy);
            switch (plan) {
                case 'feed':
                    return db
                        .select(entryFields)
                        .from(e)
                        .innerJoin(fs, eq(fs.feedId, e.feedId))
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(ei, interaction)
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
                        .leftJoin(ei, interaction)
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
                                filterWhere(entryQuery.filter, pe, pei),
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
                        .leftJoin(ei, interaction)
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
                    .leftJoin(
                        ei,
                        and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                    )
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
                    read: bool(sql`${effectiveRead}`),
                    readChangedAt: ei.readChangedAt,
                    starred: bool(sql`${ei.starredAt} IS NOT NULL`),
                    starredAt: ei.starredAt,
                    archived: bool(sql`${ei.archivedAt} IS NOT NULL`),
                    archivedAt: ei.archivedAt,
                })
                .from(e)
                .innerJoin(
                    fs,
                    and(eq(fs.feedId, e.feedId), eq(fs.userId, userId)),
                )
                .leftJoin(
                    ei,
                    and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                )
                .where(and(inIds(e.id, entryIds), isNull(ei.filteredAt)));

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
                        .leftJoin(
                            ei,
                            and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                        )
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
                        .innerJoin(
                            fs,
                            and(eq(fs.feedId, e.feedId), eq(fs.userId, userId)),
                        )
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(
                            ei,
                            and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                        )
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
                            readChangedAt: ei.readChangedAt,
                            starredAt: ei.starredAt,
                            archivedAt: ei.archivedAt,
                        })
                        .from(e)
                        .innerJoin(
                            fs,
                            and(eq(fs.feedId, e.feedId), eq(fs.userId, userId)),
                        )
                        .innerJoin(f, eq(f.id, e.feedId))
                        .leftJoin(
                            ei,
                            and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                        )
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

            setRead: (userId: number, entryId: number, desired: boolean) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setRead(userId, entryId, desired, now),
                    ),
                ),
            setStarred: (userId: number, entryId: number, desired: boolean) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setStarred(userId, entryId, desired, now),
                    ),
                ),
            setArchived: (userId: number, entryId: number, desired: boolean) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setArchived(userId, entryId, desired, now),
                    ),
                ),
            setReadMany: (
                userId: number,
                entryIds: readonly number[],
                desired: boolean,
            ) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setReadMany(userId, entryIds, desired, now),
                    ),
                ),
            setStarredMany: (
                userId: number,
                entryIds: readonly number[],
                desired: boolean,
            ) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setStarredMany(userId, entryIds, desired, now),
                    ),
                ),
            setArchivedMany: (
                userId: number,
                entryIds: readonly number[],
                desired: boolean,
            ) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.setArchivedMany(userId, entryIds, desired, now),
                    ),
                ),
            advanceReadThrough: (userId: number, feedId: number) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.advanceReadThrough(userId, feedId, now),
                    ),
                ),
            /** Marks a category, or the whole library, as read in one batch. */
            advanceReadThroughScope: (
                userId: number,
                scope: ReaderEntryScope,
            ) =>
                Clock.currentTimeMillis.pipe(
                    Effect.flatMap((now) =>
                        legacy.advanceReadThroughScope(userId, scope, now),
                    ),
                ),

            /**
             * Applies read, star, and archive changes to many entries with a
             * few set-based statements, then returns the visible entries'
             * resulting state in the order of `entryIds`.
             */
            updateEntries: Effect.fn('reader.entries.update')(function* (
                userId: number,
                entryIds: readonly number[],
                changes: {
                    readonly read?: boolean;
                    readonly starred?: boolean;
                    readonly archived?: boolean;
                },
            ) {
                const now = yield* Clock.currentTimeMillis;
                if (changes.read !== undefined) {
                    yield* legacy.setReadMany(
                        userId,
                        entryIds,
                        changes.read,
                        now,
                    );
                }
                if (changes.starred !== undefined) {
                    yield* legacy.setStarredMany(
                        userId,
                        entryIds,
                        changes.starred,
                        now,
                    );
                }
                if (changes.archived !== undefined) {
                    yield* legacy.setArchivedMany(
                        userId,
                        entryIds,
                        changes.archived,
                        now,
                    );
                }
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
