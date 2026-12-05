import { and, eq, sql } from 'drizzle-orm';

import { type Db, insertRow, value } from '../db/database';
import { chartDailyRefreshes as daily, feedRefreshes } from '../db/schema';

const fr = feedRefreshes;

/**
 * Adds history row `historyId` to its feed's counters for the day, as one
 * statement of a batch. With `afterChange`, it applies only when the
 * statement before it changed one row.
 */
export const countDailyRefresh = (
    db: Db,
    historyId: number,
    options: { readonly successful: boolean; readonly afterChange: boolean },
) =>
    db
        .insert(daily)
        .select(
            db
                .select(
                    insertRow({
                        feedId: fr.feedId,
                        dayStart: sql<number>`${fr.refreshedAt} - (${fr.refreshedAt} % 86400000)`,
                        attemptsCount: value(1),
                        successesCount: value(options.successful ? 1 : 0),
                        failuresCount: value(options.successful ? 0 : 1),
                        entriesCreatedCount: fr.entriesCreated,
                        createdAt: fr.refreshedAt,
                        updatedAt: fr.refreshedAt,
                    }),
                )
                .from(fr)
                .where(
                    and(
                        eq(fr.id, historyId),
                        options.afterChange ? sql`changes() = 1` : undefined,
                    ),
                ),
        )
        .onConflictDoUpdate({
            target: [daily.feedId, daily.dayStart],
            set: {
                attemptsCount: sql`${daily.attemptsCount} + 1`,
                successesCount: sql`${daily.successesCount} + excluded.successes_count`,
                failuresCount: sql`${daily.failuresCount} + excluded.failures_count`,
                entriesCreatedCount: sql`${daily.entriesCreatedCount} + excluded.entries_created_count`,
                updatedAt: sql`excluded.updated_at`,
            },
        });
