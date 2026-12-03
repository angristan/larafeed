/**
 * Read state. An entry is read when its entry_interactions.read_override
 * says so, or else when its ID is at or below its subscription's
 * read_through_entry_id watermark. Unread entries are then an index range
 * above each watermark, plus the few overrides.
 *
 * Every query that reads or writes this state goes through this module.
 * The fragments default to the `entries`, `entry_interactions`, and
 * `feed_subscriptions` tables; pass aliases when a query joins its own.
 */
import {
    and,
    eq,
    gt,
    inArray,
    isNotNull,
    isNull,
    lte,
    max,
    or,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';

import { type Db, insertRow, NULL, value } from './database';
import { entries, entryInteractions, feedSubscriptions, feeds } from './schema';

const e = entries;
const f = feeds;
const fs = feedSubscriptions;
const ei = entryInteractions;

interface Subscription {
    readonly readThroughEntryId: SQLiteColumn;
}
interface Interaction {
    readonly readOverride: SQLiteColumn;
}

/** 1 when the watermark alone makes the entry read, else 0. */
const naturalRead = (
    entryId: SQLiteColumn = e.id,
    subscription: Subscription = fs,
) => sql<number>`CASE
    WHEN ${subscription.readThroughEntryId} IS NOT NULL AND ${entryId} <= ${subscription.readThroughEntryId} THEN 1
    ELSE 0 END`;

/** 1 when the entry is read, else 0. */
export const effectiveRead = (
    entryId: SQLiteColumn = e.id,
    interaction: Interaction = ei,
    subscription: Subscription = fs,
) => sql<number>`CASE
    WHEN ${interaction.readOverride} IS NOT NULL THEN ${interaction.readOverride}
    WHEN ${subscription.readThroughEntryId} IS NOT NULL AND ${entryId} <= ${subscription.readThroughEntryId} THEN 1
    ELSE 0 END`;

/**
 * A subscription's visible and unread entry counts, without reading the
 * feed's entries. feeds.entry_count counts the feed's entries and
 * feed_subscriptions.read_through_count those at or below the watermark.
 * The subscription's entry_interactions rows, which are sparse (an
 * override, a star, an archive, or a filter), correct them.
 *
 * The fragments expect `fs`, its feed `f`, and `countedInteractions`
 * joined, grouped by subscription.
 */
const ci = alias(entryInteractions, 'ci');
const watermark = sql`COALESCE(${fs.readThroughEntryId}, 0)`;
export const subscriptionTotalCount = sql<number>`${f.entryCount} - COALESCE(SUM(
    CASE WHEN ${ci.filteredAt} IS NOT NULL THEN 1 ELSE 0 END), 0)`;
// Each interaction row moves the count from what the watermark alone says
// (unread when above it) to the entry's real state (unread when visible
// and not read).
export const subscriptionUnreadCount = sql<number>`${f.entryCount} - ${fs.readThroughCount}
    + COALESCE(SUM(CASE WHEN ${ci.entryId} IS NULL THEN 0 ELSE
        (CASE WHEN ${ci.filteredAt} IS NULL
            AND COALESCE(${ci.readOverride}, ${ci.entryId} <= ${watermark}) = 0
            THEN 1 ELSE 0 END)
        - (CASE WHEN ${ci.entryId} > ${watermark} THEN 1 ELSE 0 END)
    END), 0)`;
export const countedInteractions = {
    table: ci,
    on: and(eq(ci.userId, fs.userId), eq(ci.feedId, fs.feedId)),
};

/** One row per subscription matching `where` (over `fs`), with its counts. */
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
        .leftJoin(countedInteractions.table, countedInteractions.on)
        .where(where)
        .groupBy(fs.userId, fs.feedId)
        .as('counts');

const ue = alias(entries, 'ue');
const uei = alias(entryInteractions, 'uei');
const ufs = alias(feedSubscriptions, 'ufs');

/**
 * The user's visible unread entry IDs, as a subquery with an `id` column:
 * the entries above each watermark that no override marks read, plus the
 * unread overrides at or below it. Both parts are index ranges. `where`
 * narrows the entries; it receives the alias to filter on.
 */
export const unreadEntryIds = (
    db: Db,
    userId: number,
    where: (entry: typeof ue) => SQL | undefined,
) => {
    const watermark = sql`COALESCE(${ufs.readThroughEntryId}, 0)`;
    return db
        .select({ id: ue.id })
        .from(ufs)
        .innerJoin(ue, and(eq(ue.feedId, ufs.feedId), gt(ue.id, watermark)))
        .leftJoin(uei, and(eq(uei.userId, ufs.userId), eq(uei.entryId, ue.id)))
        .where(
            and(
                eq(ufs.userId, userId),
                isNull(uei.filteredAt),
                sql`COALESCE(${uei.readOverride}, 0) = 0`,
                where(ue),
            ),
        )
        .unionAll(
            db
                .select({ id: ue.id })
                .from(uei)
                .innerJoin(
                    ufs,
                    and(eq(ufs.userId, uei.userId), eq(ufs.feedId, uei.feedId)),
                )
                .innerJoin(ue, eq(ue.id, uei.entryId))
                .where(
                    and(
                        eq(uei.userId, userId),
                        eq(uei.readOverride, 0),
                        isNull(uei.filteredAt),
                        lte(uei.entryId, watermark),
                        where(ue),
                    ),
                ),
        )
        .as('unread');
};

/** The watermark of an entry_interactions row's own subscription. */
const rowWatermark = (db: Db) =>
    db
        .select({ id: fs.readThroughEntryId })
        .from(fs)
        .where(and(eq(fs.userId, ei.userId), eq(fs.feedId, ei.feedId)));

/**
 * The statements that mark the user's visible entries picked by `entries`
 * (a condition on an entry ID column) as read or unread. An override is
 * stored only where the watermark alone says otherwise; rows left with no
 * state are deleted. `userId` and `now` may be placeholders.
 */
export const setReadStatements = (
    db: Db,
    input: {
        readonly userId: number | Placeholder;
        readonly entries: (entryId: SQLiteColumn) => SQL;
        readonly read: boolean;
        readonly now: number | Placeholder;
    },
) => {
    const { userId, entries: picked, now } = input;
    const desired = input.read ? 1 : 0;
    const rowNaturalRead = sql`(${db
        .select({ read: naturalRead(ei.entryId) })
        .from(fs)
        .where(and(eq(fs.userId, ei.userId), eq(fs.feedId, ei.feedId)))})`;
    const isNatural = sql`${rowNaturalRead} = ${desired}`;
    const expected = sql`CASE WHEN ${isNatural} THEN NULL ELSE ${desired} END`;
    const rows = and(
        eq(ei.userId, userId),
        picked(ei.entryId),
        isNull(ei.filteredAt),
    );
    return [
        db
            .delete(ei)
            .where(
                and(
                    rows,
                    isNotNull(ei.readOverride),
                    isNull(ei.starredAt),
                    isNull(ei.archivedAt),
                    isNatural,
                ),
            ),
        db
            .update(ei)
            .set({
                readOverride: expected,
                readChangedAt: sql`CASE WHEN ${isNatural} THEN NULL ELSE ${now} END`,
                updatedAt: value(now),
            })
            .where(and(rows, sql`${ei.readOverride} IS NOT (${expected})`)),
        db
            .insert(ei)
            .select(
                db
                    .select(
                        insertRow({
                            userId: value(userId),
                            feedId: e.feedId,
                            entryId: e.id,
                            readOverride: value(desired),
                            readChangedAt: value(now),
                            starredAt: NULL,
                            archivedAt: NULL,
                            filteredAt: NULL,
                            createdAt: value(now),
                            updatedAt: value(now),
                        }),
                    )
                    .from(e)
                    .innerJoin(
                        fs,
                        and(eq(fs.feedId, e.feedId), eq(fs.userId, userId)),
                    )
                    .leftJoin(
                        ei,
                        and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                    )
                    .where(
                        and(
                            picked(e.id),
                            isNull(ei.filteredAt),
                            sql`${naturalRead()} <> ${desired}`,
                        ),
                    ),
            )
            .onConflictDoNothing(),
    ] as const;
};

/**
 * The statements that mark every entry of the user's subscriptions
 * matching `subscriptions` (over `feed_subscriptions`) as read: each
 * watermark moves to its feed's newest entry, and the overrides at or
 * below it are dropped.
 */
export const readThroughStatements = (
    db: Db,
    input: {
        readonly userId: number;
        readonly subscriptions: SQL | undefined;
        readonly now: number;
    },
) => {
    const { userId, subscriptions, now } = input;
    const newest = sql<number | null>`(${db
        .select({ id: max(e.id) })
        .from(e)
        .where(eq(e.feedId, fs.feedId))})`;
    const overridden = and(
        eq(ei.userId, userId),
        inArray(
            ei.feedId,
            db.select({ feedId: fs.feedId }).from(fs).where(subscriptions),
        ),
        isNotNull(ei.readOverride),
        lte(ei.entryId, sql`(${rowWatermark(db)})`),
    );
    return [
        db
            .update(fs)
            .set({
                readThroughEntryId: newest,
                // Every entry is at or below the newest one.
                readThroughCount: sql`(${db
                    .select({ count: f.entryCount })
                    .from(f)
                    .where(eq(f.id, fs.feedId))})`,
                updatedAt: now,
            })
            .where(
                and(
                    subscriptions,
                    sql`${newest} IS NOT NULL`,
                    or(
                        isNull(fs.readThroughEntryId),
                        sql`${fs.readThroughEntryId} < ${newest}`,
                    ),
                ),
            ),
        db
            .delete(ei)
            .where(
                and(
                    overridden,
                    isNull(ei.starredAt),
                    isNull(ei.archivedAt),
                    isNull(ei.filteredAt),
                ),
            ),
        db
            .update(ei)
            .set({ readOverride: null, readChangedAt: null, updatedAt: now })
            .where(overridden),
    ] as const;
};
