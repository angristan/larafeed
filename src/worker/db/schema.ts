/**
 * Drizzle definitions of the D1 tables that the reader, charts, compat and
 * subscriptions modules query. The SQL files in migrations/ own the schema;
 * these definitions only describe it, and schema.worker.test.ts checks that
 * both agree. Column keys are camelCase and map to snake_case columns.
 */
import {
    blob,
    customType,
    integer,
    primaryKey,
    sqliteTable,
    text,
} from 'drizzle-orm/sqlite-core';

const bytes = customType<{ data: Uint8Array; driverData: Uint8Array }>({
    dataType: () => 'blob',
});

export const users = sqliteTable('users', {
    id: integer().primaryKey(),
    webauthnUserHandle: blob().notNull(),
    username: text().notNull(),
    email: text().notNull(),
    displayName: text().notNull(),
    isAdmin: integer({ mode: 'boolean' }).notNull().default(false),
    disabledAt: integer(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
    mcpEnabledAt: integer(),
});

export const feeds = sqliteTable('feeds', {
    id: integer().primaryKey(),
    name: text().notNull(),
    feedUrl: text().notNull(),
    siteUrl: text(),
    faviconUrl: text(),
    faviconIsDark: integer({ mode: 'boolean' }),
    faviconUpdatedAt: integer(),
    etag: text(),
    lastModified: text(),
    isGone: integer({ mode: 'boolean' }).notNull().default(false),
    consecutiveFailures: integer().notNull().default(0),
    lastAttemptAt: integer(),
    lastSuccessfulRefreshAt: integer(),
    latestEntryAt: integer(),
    nextRefreshAt: integer().notNull(),
    lastErrorClass: text(),
    lastErrorMessage: text(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
    lastFailedRefreshAt: integer(),
    consecutiveNotFoundFailures: integer().notNull().default(0),
    faviconAssetHash: text(),
    consecutiveUnchangedRefreshes: integer().notNull().default(0),
    publisherRefreshIntervalMs: integer(),
    entryWindowTruncated: integer({ mode: 'boolean' }).notNull().default(false),
    feedFaviconUrl: text(),
    movedToUrl: text(),
    // Kept by the entries_count_* triggers of migration 0029.
    entryCount: integer().notNull().default(0),
});

export const entries = sqliteTable('entries', {
    id: integer().primaryKey(),
    feedId: integer().notNull(),
    deduplicationKey: bytes().notNull(),
    sourceId: text(),
    title: text().notNull(),
    url: text(),
    author: text(),
    publishedAt: integer().notNull(),
    sourceUpdatedAt: integer(),
    contentStatus: text({ enum: ['stored', 'empty', 'oversized'] }).notNull(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
    searchIndexedAt: integer(),
});

export const entryContents = sqliteTable('entry_contents', {
    entryId: integer().primaryKey(),
    contentHtml: text().notNull(),
    contentHash: bytes().notNull(),
    encodedSizeBytes: integer().notNull(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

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

export const entryInteractions = sqliteTable(
    'entry_interactions',
    {
        userId: integer().notNull(),
        feedId: integer().notNull(),
        entryId: integer().notNull(),
        readOverride: integer(),
        readChangedAt: integer(),
        starredAt: integer(),
        archivedAt: integer(),
        filteredAt: integer(),
        createdAt: integer().notNull(),
        updatedAt: integer().notNull(),
    },
    (table) => [primaryKey({ columns: [table.userId, table.entryId] })],
);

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

export const feedRefreshes = sqliteTable('feed_refreshes', {
    id: integer().primaryKey(),
    feedId: integer().notNull(),
    jobId: integer(),
    refreshedAt: integer().notNull(),
    wasSuccessful: integer({ mode: 'boolean' }).notNull(),
    wasNotModified: integer({ mode: 'boolean' }).notNull().default(false),
    httpStatus: integer(),
    entriesSeen: integer().notNull().default(0),
    entriesCreated: integer().notNull().default(0),
    entriesUpdated: integer().notNull().default(0),
    durationMs: integer(),
    errorClass: text(),
    errorMessage: text(),
    createdAt: integer().notNull(),
});

export const feedIdSequence = sqliteTable('feed_id_sequence', {
    singleton: integer().primaryKey(),
    nextId: integer().notNull(),
});

export const entryIdSequence = sqliteTable('entry_id_sequence', {
    singleton: integer().primaryKey(),
    nextId: integer().notNull(),
});
