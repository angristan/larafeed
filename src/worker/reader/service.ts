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
    gt,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    or,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import {
    alias,
    type SQLiteColumn,
    type SQLiteInsertSelectQueryBuilder,
} from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import {
    Database,
    idsValue,
    inIds,
    inIdsPlaceholder,
    insertRow,
    NULL,
    type Prepared,
    preparedByShape,
    value,
} from '../db/database';
import {
    countedInteractions,
    effectiveRead,
    readThroughStatements,
    setReadStatements,
    subscriptionCounts,
    subscriptionTotalCount,
    subscriptionUnreadCount,
} from '../db/read-state';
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

type EntryScope<Id> =
    | { readonly type: 'all' }
    | { readonly type: 'feed'; readonly id: Id }
    | { readonly type: 'category'; readonly id: Id };
export type ReaderEntryScope = EntryScope<number>;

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
    read: bool(effectiveRead()),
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

// A bound value, or a placeholder of a prepared query.
type Value = number | Placeholder;

const scopeWhere = (scope: EntryScope<Value>, userId: Value) => {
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
    scope: EntryScope<Value>,
    userId: Value,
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
            return sql`${effectiveRead(entry.id, interaction)} = 0`;
        case 'read':
            return sql`${effectiveRead(entry.id, interaction)} = 1`;
        case 'favorites':
            return isNotNull(interaction.starredAt);
        case 'all':
            return undefined;
    }
};
const orderColumnOf = (orderBy: ReaderOrder, entry: EntryTable = e) =>
    orderBy === 'created_at' ? entry.createdAt : entry.publishedAt;
interface Range {
    readonly from?: Value | undefined;
    readonly to?: Value | undefined;
}
const rangeWhere = (
    orderBy: ReaderOrder,
    range: Range | undefined,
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
const cursorWhere = (query: EntryQueryShape, entry: EntryTable = e) => {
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
 * An entry list query with a placeholder for each value. List queries are
 * prepared once per shape: building one costs about as much CPU as D1
 * takes to run it.
 */
interface EntryQueryShape {
    readonly scope: EntryScope<Placeholder>;
    readonly filter: ReaderFilter;
    readonly orderBy: ReaderOrder;
    readonly cursor: {
        readonly orderValue: Placeholder;
        readonly id: Placeholder;
    } | null;
    readonly range: Range | undefined;
}
const param = {
    userId: sql.placeholder('userId'),
    scopeId: sql.placeholder('scopeId'),
    cursorValue: sql.placeholder('cursorValue'),
    cursorId: sql.placeholder('cursorId'),
    from: sql.placeholder('from'),
    to: sql.placeholder('to'),
    limit: sql.placeholder('limit'),
    now: sql.placeholder('now'),
    dayStart: sql.placeholder('dayStart'),
};
const shapeOf = (query: ReaderEntryQuery): EntryQueryShape => ({
    scope:
        query.scope.type === 'all'
            ? query.scope
            : { type: query.scope.type, id: param.scopeId },
    filter: query.filter,
    orderBy: query.orderBy,
    cursor:
        query.cursor === null
            ? null
            : { orderValue: param.cursorValue, id: param.cursorId },
    // A range with no bound is no range: the total then comes from the
    // stored counts instead of a scan.
    range:
        query.range?.from === undefined && query.range?.to === undefined
            ? undefined
            : {
                  from: query.range.from === undefined ? undefined : param.from,
                  to: query.range.to === undefined ? undefined : param.to,
              },
});
/** Names the shape of `query`: queries with the same name share SQL. */
const shapeKey = ({
    scope,
    filter,
    orderBy,
    cursor,
    range,
}: ReaderEntryQuery) =>
    [
        scope.type,
        filter,
        orderBy,
        cursor === null ? '' : 'after',
        range?.from === undefined ? '' : 'from',
        range?.to === undefined ? '' : 'to',
    ].join(' ');
const valuesOf = (userId: number, query: ReaderEntryQuery) => ({
    userId,
    scopeId: query.scope.type === 'all' ? null : query.scope.id,
    cursorValue: query.cursor?.orderValue,
    cursorId: query.cursor?.id,
    from: query.range?.from,
    to: query.range?.to,
    limit: query.pageSize + 1,
});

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
        const { db, query, batchThen, executeBatch, executeBatchThen } =
            yield* Database;

        const planQueries =
            preparedByShape<ReturnType<typeof preparePlanQuery>>();
        const preparePlanQuery = (scope: EntryQueryShape['scope']) => {
            const scoped = db
                .select({ feedId: fs.feedId })
                .from(fs)
                .where(
                    and(
                        eq(fs.userId, param.userId),
                        scope.type === 'category'
                            ? eq(fs.categoryId, scope.id)
                            : undefined,
                    ),
                )
                .limit(PER_FEED_PLAN_MAX_FEEDS + 1)
                .as('scoped');
            return db.select({ total: count() }).from(scoped).prepare();
        };
        const entryListPlan = (
            entryQuery: ReaderEntryQuery,
            values: ReturnType<typeof valuesOf>,
        ) =>
            Effect.gen(function* () {
                if (entryQuery.filter === 'favorites')
                    return 'starred' as const;
                if (entryQuery.scope.type === 'feed') return 'feed' as const;
                const plan = planQueries(entryQuery.scope.type, () =>
                    preparePlanQuery(shapeOf(entryQuery).scope),
                );
                const [row] = yield* query(plan.execute(values));
                return (row?.total ?? 0) > PER_FEED_PLAN_MAX_FEEDS
                    ? ('global' as const)
                    : ('perFeed' as const);
            });

        /** The page query of an entry list: one row more than the page size. */
        const preparePage = (
            entryQuery: EntryQueryShape,
            plan: EntryListPlan,
        ) => {
            const limit = param.limit;
            const visible = and(
                isNull(ei.filteredAt),
                filterWhere(entryQuery.filter),
                rangeWhere(entryQuery.orderBy, entryQuery.range),
                cursorWhere(entryQuery),
            );
            const scope = scopeWhere(entryQuery.scope, param.userId);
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
                        .limit(limit)
                        .prepare();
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
                        .limit(limit)
                        .prepare();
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
                                eq(ei.userId, param.userId),
                                isNotNull(ei.starredAt),
                                scope,
                                visible,
                            ),
                        )
                        .orderBy(...order)
                        .limit(limit)
                        .prepare();
                case 'perFeed': {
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
                        .limit(limit)
                        .prepare();
                }
            }
        };
        const pageQueries = preparedByShape<ReturnType<typeof preparePage>>();
        const pageQuery = (entryQuery: ReaderEntryQuery, plan: EntryListPlan) =>
            pageQueries(`${plan} ${shapeKey(entryQuery)}`, () =>
                preparePage(shapeOf(entryQuery), plan),
            );

        /**
         * The number of entries in the scope, for the first page. Without a
         * range it adds up the stored per-subscription counts, or counts the
         * starred interactions, instead of reading every entry.
         */
        const prepareTotal = (entryQuery: EntryQueryShape) => {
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
                            scopeWhere(entryQuery.scope, param.userId),
                            isNull(ei.filteredAt),
                            filterWhere(entryQuery.filter),
                            rangeWhere(entryQuery.orderBy, entryQuery.range),
                        ),
                    )
                    .prepare();
            }
            const scope = subscriptionScopeWhere(
                entryQuery.scope,
                param.userId,
            );
            if (entryQuery.filter === 'favorites') {
                return db
                    .select({ total: count() })
                    .from(ei)
                    .crossJoin(fs)
                    .where(
                        and(
                            eq(fs.userId, ei.userId),
                            eq(fs.feedId, ei.feedId),
                            eq(ei.userId, param.userId),
                            isNotNull(ei.starredAt),
                            isNull(ei.filteredAt),
                            scope,
                        ),
                    )
                    .prepare();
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
                .from(counts)
                .prepare();
        };
        const totalQueries = preparedByShape<ReturnType<typeof prepareTotal>>();
        const totalQuery = (entryQuery: ReaderEntryQuery) =>
            totalQueries(shapeKey({ ...entryQuery, cursor: null }), () =>
                prepareTotal(shapeOf(entryQuery)),
            );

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
            const values = valuesOf(userId, entryQuery);
            const plan = yield* entryListPlan(entryQuery, values);
            const [[total], rows] = yield* executeBatch(
                [totalQuery(entryQuery), pageQuery(entryQuery, plan)],
                values,
            );
            return {
                total: total?.total ?? 0,
                ...pageOf(entryQuery, rows),
            };
        });

        /** The state of the visible entries among the `ids` placeholder. */
        const prepareInteractions = (many: boolean) =>
            db
                .select({
                    entryId: e.id,
                    feedId: e.feedId,
                    read: bool(effectiveRead()),
                    readChangedAt: ei.readChangedAt,
                    starred: bool(sql`${ei.starredAt} IS NOT NULL`),
                    starredAt: ei.starredAt,
                    archived: bool(sql`${ei.archivedAt} IS NOT NULL`),
                    archivedAt: ei.archivedAt,
                })
                .from(e)
                .innerJoin(
                    fs,
                    and(eq(fs.feedId, e.feedId), eq(fs.userId, param.userId)),
                )
                .leftJoin(
                    ei,
                    and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                )
                .where(and(inIdsPlaceholder(e.id, many), isNull(ei.filteredAt)))
                .prepare();
        const interactionQueries = {
            one: prepareInteractions(false),
            many: prepareInteractions(true),
        };

        // Built once: the entry view is the hottest read, and building the
        // query costs more CPU than running it.
        const findEntryQuery = db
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
                and(
                    eq(fs.feedId, e.feedId),
                    eq(fs.userId, sql.placeholder('userId')),
                ),
            )
            .innerJoin(f, eq(f.id, e.feedId))
            .leftJoin(ei, and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)))
            .leftJoin(entryContents, eq(entryContents.entryId, e.id))
            .where(
                and(
                    eq(e.id, sql.placeholder('entryId')),
                    isNull(ei.filteredAt),
                ),
            )
            .prepare();

        const visible = (userId: Value) =>
            and(eq(fs.feedId, e.feedId), eq(fs.userId, userId));
        const ownInteraction = and(
            eq(ei.userId, fs.userId),
            eq(ei.entryId, e.id),
        );

        const a = chartDailyActivity;
        type Activity = 'markedRead' | 'markedUnread' | 'saved' | 'unsaved';
        /** A chart_daily_activity row for today, for `insertRow`. */
        const activityRow = (
            at: { userId: Value; now: Value; dayStart: Value },
            feedId: SQLiteColumn,
            activity: Activity,
            total: SQL<number> | SQL.Aliased<number>,
        ) => {
            const counted = (name: Activity) =>
                name === activity ? total : value(0);
            return insertRow({
                userId: value(at.userId),
                feedId,
                dayStart: value(at.dayStart),
                markedReadCount: counted('markedRead'),
                markedUnreadCount: counted('markedUnread'),
                savedCount: counted('saved'),
                unsavedCount: counted('unsaved'),
                createdAt: value(at.now),
                updatedAt: value(at.now),
            });
        };
        const addActivity = (rows: SQLiteInsertSelectQueryBuilder<typeof a>) =>
            db
                .insert(a)
                .select(rows)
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

        /*
         * The entry changes are prepared once per flag, value, and form of
         * the `ids` placeholder, and bound to `changeValues`.
         */
        const changeValues = (
            userId: number,
            now: number,
            entryIds: readonly number[],
        ) => ({
            userId,
            now,
            dayStart: now - (now % UTC_DAY_MS),
            ids: idsValue(entryIds),
        });

        /** Counts the visible entries among `ids` matching `where`, per feed. */
        const entryActivity = (many: boolean, activity: Activity, where: SQL) =>
            addActivity(
                db
                    .select(activityRow(param, e.feedId, activity, count()))
                    .from(e)
                    .innerJoin(fs, visible(param.userId))
                    .leftJoin(ei, ownInteraction)
                    .where(
                        and(
                            inIdsPlaceholder(e.id, many),
                            isNull(ei.filteredAt),
                            where,
                        ),
                    )
                    .groupBy(e.feedId),
            );

        /** Sets or clears starred_at or archived_at on the visible `ids`. */
        const timestampStatements = (
            many: boolean,
            column: 'starredAt' | 'archivedAt',
            desired: boolean,
        ) => {
            const now = value(param.now);
            if (!desired) {
                const other =
                    column === 'starredAt' ? 'archivedAt' : 'starredAt';
                const rows = and(
                    eq(ei.userId, param.userId),
                    inIdsPlaceholder(ei.entryId, many),
                    isNull(ei.filteredAt),
                    isNotNull(ei[column]),
                );
                return [
                    db
                        .delete(ei)
                        .where(
                            and(
                                rows,
                                isNull(ei.readOverride),
                                isNull(ei[other]),
                            ),
                        )
                        .prepare(),
                    db
                        .update(ei)
                        .set({ [column]: null, updatedAt: now })
                        .where(rows)
                        .prepare(),
                ];
            }
            const stamp = (name: typeof column) =>
                name === column ? now : NULL;
            return [
                db
                    .insert(ei)
                    .select(
                        db
                            .select(
                                insertRow({
                                    userId: value(param.userId),
                                    feedId: e.feedId,
                                    entryId: e.id,
                                    readOverride: NULL,
                                    readChangedAt: NULL,
                                    starredAt: stamp('starredAt'),
                                    archivedAt: stamp('archivedAt'),
                                    filteredAt: NULL,
                                    createdAt: now,
                                    updatedAt: now,
                                }),
                            )
                            .from(e)
                            .innerJoin(fs, visible(param.userId))
                            .leftJoin(ei, ownInteraction)
                            .where(
                                and(
                                    inIdsPlaceholder(e.id, many),
                                    isNull(ei.filteredAt),
                                ),
                            ),
                    )
                    .onConflictDoUpdate({
                        target: [ei.userId, ei.entryId],
                        set: { [column]: now, updatedAt: now },
                        setWhere: and(
                            isNull(ei[column]),
                            isNull(ei.filteredAt),
                        ),
                    })
                    .prepare(),
            ];
        };

        type Flag = 'read' | 'starred' | 'archived';
        /**
         * The statements that set `flag` to `desired` on the visible entries
         * among `ids`: the chart activity, counted before the change, then
         * the change.
         */
        const prepareChange = (
            flag: Flag,
            desired: boolean,
            many: boolean,
        ): Prepared<unknown>[] => {
            switch (flag) {
                case 'read':
                    return [
                        entryActivity(
                            many,
                            desired ? 'markedRead' : 'markedUnread',
                            sql`${effectiveRead()} <> ${desired ? 1 : 0}`,
                        ).prepare(),
                        ...setReadStatements(db, {
                            userId: param.userId,
                            entries: (column) => inIdsPlaceholder(column, many),
                            read: desired,
                            now: param.now,
                        }).map((statement) => statement.prepare()),
                    ];
                case 'starred':
                    return [
                        entryActivity(
                            many,
                            desired ? 'saved' : 'unsaved',
                            desired
                                ? isNull(ei.starredAt)
                                : isNotNull(ei.starredAt),
                        ).prepare(),
                        ...timestampStatements(many, 'starredAt', desired),
                    ];
                case 'archived':
                    return timestampStatements(many, 'archivedAt', desired);
            }
        };
        const changeQueries = preparedByShape<Prepared<unknown>[]>();
        const changeQuery = (flag: Flag, desired: boolean, many: boolean) =>
            changeQueries(`${flag} ${desired} ${many}`, () =>
                prepareChange(flag, desired, many),
            );

        const setOne =
            (flag: Flag) =>
            (userId: number, entryId: number, desired: boolean) =>
                Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    const [row] = yield* executeBatchThen(
                        changeQuery(flag, desired, false),
                        interactionQueries.one,
                        changeValues(userId, now, [entryId]),
                    );
                    if (row === undefined) return yield* new NotFound();
                    return row;
                });

        const prepareVisibleCount = (many: boolean) =>
            db
                .select({ total: count() })
                .from(e)
                .innerJoin(fs, visible(param.userId))
                .leftJoin(ei, ownInteraction)
                .where(and(inIdsPlaceholder(e.id, many), isNull(ei.filteredAt)))
                .prepare();
        const visibleCountQueries = {
            one: prepareVisibleCount(false),
            many: prepareVisibleCount(true),
        };

        /**
         * Sets `flag` on the visible entries among `entryIds`, one D1 batch
         * per chunk of IDs. Returns how many entries were visible.
         */
        const setMany =
            (flag: Flag) =>
            (userId: number, entryIds: readonly number[], desired: boolean) =>
                Effect.gen(function* () {
                    const now = yield* Clock.currentTimeMillis;
                    let found = 0;
                    for (const chunk of chunks(
                        [...new Set(entryIds)],
                        BULK_ENTRIES_PER_BATCH,
                    )) {
                        const many = chunk.length !== 1;
                        const [row] = yield* executeBatchThen(
                            changeQuery(flag, desired, many),
                            many
                                ? visibleCountQueries.many
                                : visibleCountQueries.one,
                            changeValues(userId, now, chunk),
                        );
                        found += row?.total ?? 0;
                    }
                    return found;
                });

        const subscriptionsQuery = db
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
            .leftJoin(countedInteractions.table, countedInteractions.on)
            .where(eq(fs.userId, param.userId))
            .groupBy(fs.userId, fs.feedId)
            .orderBy(
                sql`COALESCE(${fs.customFeedName}, ${f.name}) COLLATE NOCASE`,
                asc(fs.feedId),
            )
            .prepare();

        const userCounts = subscriptionCounts(db, eq(fs.userId, param.userId));
        const starred = db
            .select({ total: count() })
            .from(ei)
            .where(
                and(
                    eq(ei.userId, param.userId),
                    isNotNull(ei.starredAt),
                    isNull(ei.filteredAt),
                ),
            );
        const countsQuery = db
            .select({
                total: sql<number>`COALESCE(SUM(${userCounts.totalCount}), 0)`,
                unread: sql<number>`COALESCE(SUM(${userCounts.unreadCount}), 0)`,
                read: sql<number>`COALESCE(SUM(${userCounts.totalCount} - ${userCounts.unreadCount}), 0)`,
                starred: sql<number>`(${starred})`,
            })
            .from(userCounts)
            .prepare();

        /**
         * Marks every entry of the scope's subscriptions as read in one
         * batch, and returns each subscription's new watermark.
         */
        const advanceReadThroughScope = Effect.fn(
            'reader.subscriptions.readThrough',
        )(function* (userId: number, scope: ReaderEntryScope) {
            const now = yield* Clock.currentTimeMillis;
            const subscriptions = subscriptionScopeWhere(scope, userId);
            const counts = subscriptionCounts(db, subscriptions);
            return yield* batchThen(
                [
                    // Every unread entry is about to be marked read.
                    addActivity(
                        db
                            .select(
                                activityRow(
                                    {
                                        userId,
                                        now,
                                        dayStart: now - (now % UTC_DAY_MS),
                                    },
                                    counts.feedId,
                                    'markedRead',
                                    counts.unreadCount,
                                ),
                            )
                            .from(counts)
                            .where(gt(counts.unreadCount, 0)),
                    ),
                    ...readThroughStatements(db, {
                        userId,
                        subscriptions,
                        now,
                    }),
                ],
                db
                    .select({
                        feedId: fs.feedId,
                        readThroughEntryId: fs.readThroughEntryId,
                    })
                    .from(fs)
                    .where(subscriptions)
                    .orderBy(fs.feedId),
            );
        });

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
                        subscriptionsQuery.execute({ userId }),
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
                const [row] = yield* query(countsQuery.execute({ userId }));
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
                const values = valuesOf(userId, entryQuery);
                const plan = yield* entryListPlan(entryQuery, values);
                const rows = yield* query(
                    pageQuery(entryQuery, plan).execute(values),
                );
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
                    findEntryQuery.execute({ userId, entryId }),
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
            setReadMany: setMany('read'),
            setStarredMany: setMany('starred'),
            setArchivedMany: setMany('archived'),
            advanceReadThrough: Effect.fn('reader.subscription.readThrough')(
                function* (userId: number, feedId: number) {
                    const [row] = yield* advanceReadThroughScope(userId, {
                        type: 'feed',
                        id: feedId,
                    });
                    if (row === undefined) return yield* new NotFound();
                    return row;
                },
            ),
            advanceReadThroughScope,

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
                for (const flag of ['read', 'starred', 'archived'] as const) {
                    const desired = changes[flag];
                    if (desired !== undefined) {
                        yield* setMany(flag)(userId, entryIds, desired);
                    }
                }
                const unique = [...new Set(entryIds)];
                const found = new Map(
                    (yield* Effect.forEach(
                        chunks(unique, BULK_ENTRIES_PER_BATCH),
                        (ids) =>
                            query(
                                (ids.length === 1
                                    ? interactionQueries.one
                                    : interactionQueries.many
                                ).execute({ userId, ids: idsValue(ids) }),
                            ),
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
