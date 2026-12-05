/**
 * Pages of entries for the reader list: a scope (all feeds, a category, or
 * a feed), a filter, and an order, newest first.
 */
import type { ReaderFilter, ReaderOrder } from '@shared/schemas/reader';
import {
    and,
    count,
    desc,
    eq,
    inArray,
    isNotNull,
    isNull,
    lt,
    or,
    type Placeholder,
    sql,
} from 'drizzle-orm';
import { Effect } from 'effect';

import { Database, preparedByShape } from '../db/database';
import { subscriptionCounts } from '../db/read-state';
import {
    type EntryRow,
    type EntryScope,
    type EntryTable,
    e,
    ei,
    entryFields,
    f,
    filterWhere,
    fs,
    orderColumnOf,
    param,
    pe,
    pei,
    type ReaderEntryScope,
    rangeWhere,
    scopeWhere,
    subscriptionScopeWhere,
    toEntry,
} from './sql';

export interface ReaderEntryCursor {
    readonly orderValue: number;
    readonly id: number;
}

const CURSOR_PATTERN = /^(\d{1,15}):(\d{1,15})$/u;

/** The cursor of the page after `entry` in a list ordered by `orderBy`. */
export const encodeCursor = (
    orderBy: ReaderOrder,
    entry: {
        readonly createdAt: number;
        readonly publishedAt: number;
        readonly id: number;
    },
) =>
    `${orderBy === 'created_at' ? entry.createdAt : entry.publishedAt}:${entry.id}`;

/** The cursor `encodeCursor` made, or null for any other text. */
export const decodeCursor = (text: string): ReaderEntryCursor | null => {
    const match = CURSOR_PATTERN.exec(text);
    return match === null
        ? null
        : { orderValue: Number(match[1]), id: Number(match[2]) };
};

/** The scope of one feed, one category, or all entries; null for both. */
export const entryScopeOf = (ids: {
    readonly feedId?: number | undefined;
    readonly categoryId?: number | undefined;
}): ReaderEntryScope | null => {
    if (ids.feedId === undefined) {
        return ids.categoryId === undefined
            ? { type: 'all' }
            : { type: 'category', id: ids.categoryId };
    }
    return ids.categoryId === undefined
        ? { type: 'feed', id: ids.feedId }
        : null;
};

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

/**
 * The choices in a list query that change its SQL. Everything else is a
 * bound value, so queries with the same shape share one prepared statement:
 * building one costs about as much CPU as D1 takes to run it.
 */
interface Shape {
    readonly scope: ReaderEntryScope['type'];
    readonly filter: ReaderFilter;
    readonly orderBy: ReaderOrder;
    /** A cursor: the page after it. */
    readonly after: boolean;
    readonly from: boolean;
    readonly to: boolean;
}

const shapeOf = (query: ReaderEntryQuery): Shape => ({
    scope: query.scope.type,
    filter: query.filter,
    orderBy: query.orderBy,
    after: query.cursor !== null,
    from: query.range?.from !== undefined,
    to: query.range?.to !== undefined,
});
const keyOf = (shape: Shape, ...more: string[]) =>
    [...Object.values(shape), ...more].join(' ');

const valuesOf = (userId: number, query: ReaderEntryQuery) => ({
    userId,
    scopeId: query.scope.type === 'all' ? null : query.scope.id,
    cursorValue: query.cursor?.orderValue,
    cursorId: query.cursor?.id,
    from: query.range?.from,
    to: query.range?.to,
    limit: query.pageSize + 1,
});

const scopeOf = (shape: Shape): EntryScope<Placeholder> =>
    shape.scope === 'all'
        ? { type: 'all' }
        : { type: shape.scope, id: param.scopeId };
const rangeOf = (shape: Shape) => ({
    from: shape.from ? param.from : undefined,
    to: shape.to ? param.to : undefined,
});
// Keyset pagination: an OFFSET shifts when reads or new arrivals change the
// filtered set, skipping or repeating entries.
const afterCursor = (shape: Shape, entry: EntryTable = e) => {
    if (!shape.after) return undefined;
    const column = orderColumnOf(shape.orderBy, entry);
    return or(
        lt(column, param.cursorValue),
        and(eq(column, param.cursorValue), lt(entry.id, param.cursorId)),
    );
};
const newestFirst = (orderBy: ReaderOrder, entry: EntryTable = e) => [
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
type Plan = 'feed' | 'starred' | 'global' | 'perFeed';

// Scopes with at most this many subscriptions use the `perFeed` plan.
const PER_FEED_PLAN_MAX_FEEDS = 16;

export const makeEntryList = Effect.gen(function* () {
    const { db, query, executeBatch } = yield* Database;

    /** Counts the scope's subscriptions, up to one past the `perFeed` limit. */
    const prepareFeedCount = (scope: Shape['scope']) => {
        const scoped = db
            .select({ feedId: fs.feedId })
            .from(fs)
            .where(
                and(
                    eq(fs.userId, param.userId),
                    scope === 'category'
                        ? eq(fs.categoryId, param.scopeId)
                        : undefined,
                ),
            )
            .limit(PER_FEED_PLAN_MAX_FEEDS + 1)
            .as('scoped');
        return db.select({ total: count() }).from(scoped).prepare();
    };
    const feedCounts = preparedByShape<ReturnType<typeof prepareFeedCount>>();

    const planOf = (shape: Shape, values: ReturnType<typeof valuesOf>) =>
        Effect.gen(function* () {
            if (shape.filter === 'favorites') return 'starred' as const;
            if (shape.scope === 'feed') return 'feed' as const;
            const feedCount = feedCounts(shape.scope, () =>
                prepareFeedCount(shape.scope),
            );
            const [row] = yield* query(feedCount.execute(values));
            return (row?.total ?? 0) > PER_FEED_PLAN_MAX_FEEDS
                ? ('global' as const)
                : ('perFeed' as const);
        });

    /** One row more than the page size, so the caller knows if more follow. */
    const preparePage = (shape: Shape, plan: Plan) => {
        const visible = and(
            isNull(ei.filteredAt),
            filterWhere(shape.filter),
            rangeWhere(shape.orderBy, rangeOf(shape)),
            afterCursor(shape),
        );
        const scope = scopeWhere(scopeOf(shape), param.userId);
        const interaction = and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id));
        const order = newestFirst(shape.orderBy);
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
                    .limit(param.limit)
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
                    .limit(param.limit)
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
                    .limit(param.limit)
                    .prepare();
            case 'perFeed': {
                const feedPage = db
                    .select({ id: pe.id })
                    .from(pe)
                    .leftJoin(
                        pei,
                        and(eq(pei.userId, fs.userId), eq(pei.entryId, pe.id)),
                    )
                    .where(
                        and(
                            eq(pe.feedId, fs.feedId),
                            isNull(pei.filteredAt),
                            filterWhere(shape.filter, pe, pei),
                            rangeWhere(shape.orderBy, rangeOf(shape), pe),
                            afterCursor(shape, pe),
                        ),
                    )
                    .orderBy(...newestFirst(shape.orderBy, pe))
                    .limit(param.limit);
                return db
                    .select(entryFields)
                    .from(fs)
                    .innerJoin(e, inArray(e.id, feedPage))
                    .innerJoin(f, eq(f.id, e.feedId))
                    .leftJoin(ei, interaction)
                    .where(scope)
                    .orderBy(...order)
                    .limit(param.limit)
                    .prepare();
            }
        }
    };
    const pages = preparedByShape<ReturnType<typeof preparePage>>();

    /**
     * The number of entries in the scope. Without a range it adds up the
     * stored per-subscription counts, or counts the starred interactions,
     * instead of reading every entry.
     */
    const prepareTotal = (shape: Shape) => {
        if (shape.from || shape.to) {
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
                        scopeWhere(scopeOf(shape), param.userId),
                        isNull(ei.filteredAt),
                        filterWhere(shape.filter),
                        rangeWhere(shape.orderBy, rangeOf(shape)),
                    ),
                )
                .prepare();
        }
        const scope = subscriptionScopeWhere(scopeOf(shape), param.userId);
        if (shape.filter === 'favorites') {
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
            shape.filter === 'unread'
                ? counts.unreadCount
                : shape.filter === 'read'
                  ? sql`${counts.totalCount} - ${counts.unreadCount}`
                  : counts.totalCount;
        return db
            .select({ total: sql<number>`COALESCE(SUM(${column}), 0)` })
            .from(counts)
            .prepare();
    };
    const totals = preparedByShape<ReturnType<typeof prepareTotal>>();

    const pageOf = (
        entryQuery: ReaderEntryQuery,
        rows: readonly EntryRow[],
    ) => {
        const hasMore = rows.length > entryQuery.pageSize;
        const page = (hasMore ? rows.slice(0, entryQuery.pageSize) : rows).map(
            toEntry,
        );
        const last = page.at(-1);
        return {
            entries: page,
            nextCursor:
                hasMore && last !== undefined
                    ? encodeCursor(entryQuery.orderBy, last)
                    : null,
        };
    };

    /** A page of entries with the scope's total. */
    const listEntries = Effect.fn('reader.entries.list')(function* (
        userId: number,
        entryQuery: ReaderEntryQuery,
    ) {
        const shape = shapeOf(entryQuery);
        const values = valuesOf(userId, entryQuery);
        const plan = yield* planOf(shape, values);
        // The total does not depend on the cursor.
        const totalShape = { ...shape, after: false };
        const [[total], rows] = yield* executeBatch(
            [
                totals(keyOf(totalShape), () => prepareTotal(totalShape)),
                pages(keyOf(shape, plan), () => preparePage(shape, plan)),
            ],
            values,
        );
        return { total: total?.total ?? 0, ...pageOf(entryQuery, rows) };
    });

    /**
     * Counts the scope only for the first page. The reader keeps that
     * total while it loads more, and each count reads every entry.
     */
    const listEntryPage = Effect.fn('reader.entries.page')(function* (
        userId: number,
        entryQuery: ReaderEntryQuery,
    ) {
        if (entryQuery.cursor === null) {
            return yield* listEntries(userId, entryQuery);
        }
        const shape = shapeOf(entryQuery);
        const values = valuesOf(userId, entryQuery);
        const plan = yield* planOf(shape, values);
        const rows = yield* query(
            pages(keyOf(shape, plan), () => preparePage(shape, plan)).execute(
                values,
            ),
        );
        return { total: null, ...pageOf(entryQuery, rows) };
    });

    return { listEntries, listEntryPage };
});
