/** Daily counters behind the charts. */
import { integer, primaryKey, sqliteTable } from 'drizzle-orm/sqlite-core';

export const chartDailyActivity = sqliteTable(
    'chart_daily_activity',
    {
        userId: integer().notNull(),
        feedId: integer().notNull(),
        dayStart: integer().notNull(),
        markedReadCount: integer().notNull().default(0),
        markedUnreadCount: integer().notNull().default(0),
        savedCount: integer().notNull().default(0),
        unsavedCount: integer().notNull().default(0),
        createdAt: integer().notNull(),
        updatedAt: integer().notNull(),
    },
    (table) => [
        primaryKey({
            columns: [table.userId, table.feedId, table.dayStart],
        }),
    ],
);

export const chartDailyRefreshes = sqliteTable(
    'chart_daily_refreshes',
    {
        feedId: integer().notNull(),
        dayStart: integer().notNull(),
        attemptsCount: integer().notNull().default(0),
        successesCount: integer().notNull().default(0),
        failuresCount: integer().notNull().default(0),
        entriesCreatedCount: integer().notNull().default(0),
        createdAt: integer().notNull(),
        updatedAt: integer().notNull(),
    },
    (table) => [primaryKey({ columns: [table.feedId, table.dayStart] })],
);
