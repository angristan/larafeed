/**
 * The writes that subscribe a user to a feed, new or already known.
 */
import { and, eq, type SQL, sql } from 'drizzle-orm';
import { Clock, Effect } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import { chartDailyRefreshes, feedIdSequence } from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import type { ProcessedRefreshEntry } from '../refresh/types';
import {
    firstRefreshEntriesApplied,
    isFirstRefresh,
    makeFirstRefreshEntries,
    newFeedRow,
} from './first-refresh';
import { c, categoryExists, f, fr, fs, ownedBy } from './sql';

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

export const makeSubscribeQueries = Effect.gen(function* () {
    const { db, query, batch, runBatch } = yield* Database;
    const firstRefreshEntries = makeFirstRefreshEntries(db);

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
        const newEntries = yield* firstRefreshEntries(
            'subscriptions.subscribe',
            input,
        );

        const results = yield* runBatch([
            db
                .insert(f)
                .select(
                    db
                        .select(
                            newFeedRow({
                                ...input,
                                entryCount: input.entries.length,
                            }),
                        )
                        .from(feedIdSequence)
                        .where(
                            and(
                                eq(feedIdSequence.singleton, 1),
                                categoryExists(
                                    db,
                                    input.userId,
                                    input.categoryId,
                                ),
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
                .where(
                    and(
                        eq(f.feedUrl, feedUrl),
                        isFirstRefresh(db, historyId, f.id),
                    ),
                ),
            db
                .update(fr)
                .set({
                    entriesCreated: input.entries.length,
                    entriesUpdated: 0,
                })
                .where(eq(fr.id, historyId)),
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
                        .where(eq(fr.id, historyId)),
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
            ...newEntries,
        ]);
        const [
            _newFeed,
            created,
            subscribed,
            _feedUpdate,
            _historyUpdate,
            _chart,
            selected,
            ...entryResults
        ] = results;
        const createdFeed = created?.results.length === 1;
        if (!firstRefreshEntriesApplied(entryResults, createdFeed)) {
            return yield* new InvariantError({
                operation: 'subscriptions.subscribe',
            });
        }
        const feed = selected?.results[0];
        if (feed === undefined) return yield* new NotFound();
        return {
            feedId: Number(feed.id),
            createdFeed,
            createdSubscription: subscribed?.results.length === 1,
        };
    });

    return {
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
    };
});
