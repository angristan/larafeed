/** Feeds, their entries, and their refresh history. */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { bytes } from './columns';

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
