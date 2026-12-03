/** Each user's categories and feed subscriptions. */
import {
    integer,
    primaryKey,
    sqliteTable,
    text,
} from 'drizzle-orm/sqlite-core';

export const subscriptionCategories = sqliteTable('subscription_categories', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    name: text().notNull(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

export const feedSubscriptions = sqliteTable(
    'feed_subscriptions',
    {
        userId: integer().notNull(),
        feedId: integer().notNull(),
        categoryId: integer().notNull(),
        customFeedName: text(),
        filterRulesJson: text(),
        readThroughEntryId: integer(),
        createdAt: integer().notNull(),
        updatedAt: integer().notNull(),
        filterRevision: integer().notNull().default(0),
        dismissedMovedUrl: text(),
        readThroughCount: integer().notNull().default(0),
    },
    (table) => [primaryKey({ columns: [table.userId, table.feedId] })],
);
