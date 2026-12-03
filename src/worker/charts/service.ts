import { ChartResponse, type ChartScope } from '@shared/schemas/charts';
import {
    and,
    eq,
    gte,
    isNotNull,
    isNull,
    lt,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { effectiveRead, subscriptionCounts } from '../db/read-state';
import {
    chartDailyActivity,
    chartDailyRefreshes,
    entries,
    entryInteractions,
    feedSubscriptions,
    feeds,
    subscriptionCategories,
} from '../db/schema';
import { NotFound } from '../errors';
import {
    type ReaderEntryScope,
    subscriptionScopeWhere,
} from '../reader/service';

const DAY_MS = 24 * 60 * 60_000;

export interface ChartQuery {
    readonly userId: number;
    readonly startAt: number;
    readonly endAt: number;
    readonly scope: ReaderEntryScope;
}

const fs = feedSubscriptions;
const dayOf = (column: SQLiteColumn) =>
    sql<string>`strftime('%Y-%m-%d', ${column} / 1000, 'unixepoch')`;
const sum = (value: SQL | SQL.Aliased | SQLiteColumn) =>
    sql<number>`COALESCE(SUM(${value}), 0)`;
const countWhen = (condition: SQL) =>
    sum(sql`CASE WHEN ${condition} THEN 1 ELSE 0 END`);
const date = (timestamp: number): string =>
    new Date(timestamp).toISOString().slice(0, 10);
const rate = (numerator: number, denominator: number): number | null =>
    denominator === 0
        ? null
        : Math.round((numerator / denominator) * 10_000) / 100;

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const scopeName = Effect.fn('charts.scope')(function* (
        userId: number,
        scope: ReaderEntryScope,
    ) {
        if (scope.type === 'all') {
            return {
                type: 'all' as const,
                id: null,
                name: 'All subscriptions',
            } satisfies ChartScope;
        }
        const c = subscriptionCategories;
        const [row] = yield* query(
            scope.type === 'feed'
                ? db
                      .select({
                          name: sql<string>`COALESCE(${fs.customFeedName}, ${feeds.name})`,
                      })
                      .from(fs)
                      .innerJoin(feeds, eq(feeds.id, fs.feedId))
                      .where(
                          and(eq(fs.userId, userId), eq(fs.feedId, scope.id)),
                      )
                : db
                      .select({ name: c.name })
                      .from(c)
                      .where(and(eq(c.userId, userId), eq(c.id, scope.id))),
        );
        if (row === undefined) return yield* new NotFound();
        return { type: scope.type, id: scope.id, name: row.name };
    });

    /** The rows behind a chart: per-day cohorts, refreshes, and activity. */
    const load = Effect.fn('charts.load')(function* (input: ChartQuery) {
        const scope = yield* scopeName(input.userId, input.scope);
        const owned = subscriptionScopeWhere(input.scope, input.userId);
        const a = chartDailyActivity;
        const r = chartDailyRefreshes;
        const ei = entryInteractions;
        const counts = subscriptionCounts(db, owned);
        const cohortDay = dayOf(entries.createdAt);
        const refreshDay = dayOf(r.dayStart);
        const activityDay = dayOf(a.dayStart);
        const activityOwner = and(
            eq(fs.userId, a.userId),
            eq(fs.feedId, a.feedId),
        );
        const [cohorts, [unread], refreshes, activity, [coverage]] =
            yield* batch([
                db
                    .select({
                        date: cohortDay,
                        received: sql<number>`COUNT(*)`,
                        currentlyRead: countWhen(sql`${effectiveRead()} = 1`),
                        currentlySaved: countWhen(isNotNull(ei.starredAt)),
                    })
                    .from(entries)
                    .innerJoin(fs, eq(fs.feedId, entries.feedId))
                    .leftJoin(
                        ei,
                        and(
                            eq(ei.userId, fs.userId),
                            eq(ei.entryId, entries.id),
                        ),
                    )
                    .where(
                        and(
                            owned,
                            isNull(ei.filteredAt),
                            gte(entries.createdAt, input.startAt),
                            lt(entries.createdAt, input.endAt),
                        ),
                    )
                    .groupBy(cohortDay)
                    .orderBy(cohortDay),
                db
                    .select({ currentUnread: sum(counts.unreadCount) })
                    .from(counts),
                db
                    .select({
                        date: refreshDay,
                        successes: sum(r.successesCount),
                        failures: sum(r.failuresCount),
                        entriesCreated: sum(r.entriesCreatedCount),
                    })
                    .from(r)
                    .innerJoin(fs, eq(fs.feedId, r.feedId))
                    .where(
                        and(
                            owned,
                            gte(r.dayStart, input.startAt),
                            lt(r.dayStart, input.endAt),
                        ),
                    )
                    .groupBy(refreshDay)
                    .orderBy(refreshDay),
                db
                    .select({
                        date: activityDay,
                        markedRead: sum(a.markedReadCount),
                        markedUnread: sum(a.markedUnreadCount),
                        saved: sum(a.savedCount),
                        unsaved: sum(a.unsavedCount),
                    })
                    .from(a)
                    .innerJoin(fs, activityOwner)
                    .where(
                        and(
                            owned,
                            gte(a.dayStart, input.startAt),
                            lt(a.dayStart, input.endAt),
                        ),
                    )
                    .groupBy(activityDay)
                    .orderBy(activityDay),
                db
                    .select({ date: sql<string | null>`MIN(${activityDay})` })
                    .from(a)
                    .innerJoin(fs, activityOwner)
                    .where(owned),
            ]);
        return {
            scope,
            cohorts,
            currentUnread: unread?.currentUnread ?? 0,
            refreshes,
            activity,
            activityCoverageStart: coverage?.date ?? null,
        };
    });

    return {
        load,
        getCharts: (input: ChartQuery) =>
            load(input).pipe(
                Effect.map((loaded) => toChartResponse(input, loaded)),
            ),
    };
});

type LoadedCharts = Effect.Success<
    ReturnType<Effect.Success<typeof make>['load']>
>;

/** One entry per UTC day of the window, with totals over the window. */
export const toChartResponse = (input: ChartQuery, loaded: LoadedCharts) => {
    const cohorts = new Map(loaded.cohorts.map((row) => [row.date, row]));
    const refreshes = new Map(loaded.refreshes.map((row) => [row.date, row]));
    const activity = new Map(loaded.activity.map((row) => [row.date, row]));
    const days: ChartResponse['days'][number][] = [];
    for (
        let timestamp = input.startAt;
        timestamp < input.endAt;
        timestamp += DAY_MS
    ) {
        const currentDate = date(timestamp);
        const cohort = cohorts.get(currentDate);
        const refresh = refreshes.get(currentDate);
        const actions = activity.get(currentDate);
        const received = cohort?.received ?? 0;
        const currentlyRead = cohort?.currentlyRead ?? 0;
        // Activity counts only exist from the first recorded day on.
        const covered =
            loaded.activityCoverageStart !== null &&
            currentDate >= loaded.activityCoverageStart;
        days.push({
            date: currentDate,
            received,
            currentlyRead,
            currentlyUnread: received - currentlyRead,
            currentlySaved: cohort?.currentlySaved ?? 0,
            cohortReadThroughRate: rate(currentlyRead, received),
            markedRead: covered ? (actions?.markedRead ?? 0) : null,
            markedUnread: covered ? (actions?.markedUnread ?? 0) : null,
            saved: covered ? (actions?.saved ?? 0) : null,
            unsaved: covered ? (actions?.unsaved ?? 0) : null,
            refreshSuccesses: refresh?.successes ?? 0,
            refreshFailures: refresh?.failures ?? 0,
            refreshEntriesCreated: refresh?.entriesCreated ?? 0,
        });
    }
    const total = (key: 'received' | 'currentlyRead' | 'currentlySaved') =>
        days.reduce((sum, day) => sum + day[key], 0);
    const received = total('received');
    const currentlyRead = total('currentlyRead');
    const refreshSuccesses = days.reduce(
        (sum, day) => sum + day.refreshSuccesses,
        0,
    );
    const refreshFailures = days.reduce(
        (sum, day) => sum + day.refreshFailures,
        0,
    );
    const refreshAttempts = refreshSuccesses + refreshFailures;
    return ChartResponse.make({
        window: {
            startDate: date(input.startAt),
            endDate: date(input.endAt - DAY_MS),
            timeZone: 'UTC',
            dayCount: days.length,
        },
        scope: loaded.scope,
        summary: {
            received,
            currentlyRead,
            currentlySaved: total('currentlySaved'),
            currentUnread: loaded.currentUnread,
            cohortReadThroughRate: rate(currentlyRead, received),
            refreshAttempts,
            refreshSuccesses,
            refreshFailures,
            refreshSuccessRate: rate(refreshSuccesses, refreshAttempts),
            refreshEntriesCreated: days.reduce(
                (sum, day) => sum + day.refreshEntriesCreated,
                0,
            ),
        },
        days,
        activityCoverageStart: loaded.activityCoverageStart,
    });
};

export class Charts extends Context.Service<Charts>()('larafeed/Charts', {
    make,
}) {
    static readonly layer = Layer.effect(Charts, make);
}
