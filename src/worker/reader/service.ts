import type { ReaderEntryDetail, ReaderFilter } from '@shared/schemas/reader';
import {
    and,
    asc,
    count,
    desc,
    eq,
    gt,
    isNotNull,
    isNull,
    type SQL,
    sql,
} from 'drizzle-orm';
import type {
    SQLiteColumn,
    SQLiteInsertSelectQueryBuilder,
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
    entryContents,
    subscriptionCategories,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { feedFaviconUrl } from '../favicons/assets';
import { rewriteArticleImageUrls } from '../images/article';

import { makeEntryList, type ReaderEntryQuery } from './entry-list';
import {
    bool,
    e,
    ei,
    entryFields,
    f,
    filterWhere,
    fs,
    param,
    type ReaderEntryScope,
    rangeWhere,
    scopeWhere,
    subscriptionScopeWhere,
    toEntry,
    type Value,
} from './sql';

export type { ReaderEntryCursor, ReaderEntryQuery } from './entry-list';
export { type ReaderEntryScope, subscriptionScopeWhere } from './sql';

export interface ReaderSearchQuery {
    /** An FTS5 query string; build it with `toFtsQuery`. */
    readonly match: string;
    readonly scope: ReaderEntryScope;
    readonly filter: ReaderFilter;
    readonly range?: ReaderEntryQuery['range'];
    readonly limit: number;
    readonly offset: number;
}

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
        const { db, query, batchThen, executeBatchThen } = yield* Database;

        const { listEntries, listEntryPage } = yield* makeEntryList;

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

            listEntryPage,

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
