/**
 * The writes that move a subscription's state to another feed, and the
 * dismissal of a moved-feed notice.
 */
import {
    and,
    eq,
    exists,
    isNotNull,
    lte,
    max,
    notExists,
    or,
    sql,
} from 'drizzle-orm';
import { Clock, Effect } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import { effectiveRead } from '../db/read-state';
import { NotFound } from '../errors';
import { type Entry, ei, f, fs, n, o, ofs, oi, one, ownedBy } from './sql';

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

export const makeMoveQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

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
                wasRead: sql<number>`MAX(${effectiveRead(o.id, oi, ofs)})`.as(
                    'was_read',
                ),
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
        const [_moved, _read, _oldSubscription, _oldFeed, kept] = yield* batch([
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
    };
});
