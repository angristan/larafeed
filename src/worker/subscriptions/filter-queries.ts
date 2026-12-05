/**
 * The reads and the commit of a subscription filter rebuild.
 */
import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';
import {
    and,
    count,
    eq,
    exists,
    gt,
    isNotNull,
    isNull,
    lte,
    max,
    notExists,
    sql,
} from 'drizzle-orm';
import { Clock, Effect } from 'effect';

import { Database, inIds, insertRow, NULL, value } from '../db/database';
import { InvariantError, NotFound } from '../errors';
import { SubscriptionConflict } from './errors';
import { serializeFilterRules } from './filter-rules';
import { c, categoryExists, e, ec, ei, fs, n, ofs, one, ownedBy } from './sql';

export const makeFilterQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    return {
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
                            categoryExists(db, userId, categoryId),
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
            const [_deleted, _cleared, _filtered, updated] = yield* batch([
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
                            categoryExists(db, userId, categoryId),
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
