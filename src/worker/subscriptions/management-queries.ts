/**
 * The subscription management reads: the list with categories and recent
 * refreshes, one subscription, and a subscription's summary.
 */
import { desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { Database } from '../db/database';
import {
    countedInteractions,
    subscriptionTotalCount,
    subscriptionUnreadCount,
} from '../db/read-state';
import { feedRefreshes } from '../db/schema';
import { NotFound } from '../errors';
import { feedFaviconUrl } from '../favicons/assets';
import { parseStoredFilterRules } from './filter-rules';
import { c, categories, categoryJoin, f, fr, fs, ownedBy } from './sql';

const history = alias(feedRefreshes, 'history');

export const makeManagementQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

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

    return {
        listManagement: Effect.fn('subscriptions.listManagement')(function* (
            userId: number,
        ) {
            const owned = eq(fs.userId, userId);
            const [categoryRows, rows, refreshes] = yield* batch([
                categories(db, eq(c.userId, userId)),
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
    };
});
