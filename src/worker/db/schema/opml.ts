/** OPML imports and their items, one per feed. */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const opmlImports = sqliteTable('opml_imports', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    sourceFilename: text(),
    state: text({
        enum: ['pending', 'processing', 'completed', 'failed', 'canceled'],
    }).notNull(),
    totalItems: integer().notNull().default(0),
    succeededItems: integer().notNull().default(0),
    failedItems: integer().notNull().default(0),
    skippedItems: integer().notNull().default(0),
    startedAt: integer(),
    completedAt: integer(),
    errorClass: text(),
    errorMessage: text(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

export const opmlImportItems = sqliteTable('opml_import_items', {
    id: integer().primaryKey(),
    importId: integer().notNull(),
    userId: integer().notNull(),
    position: integer().notNull(),
    operationId: text().notNull(),
    jobId: integer(),
    title: text(),
    feedUrl: text().notNull(),
    normalizedFeedUrl: text().notNull(),
    siteUrl: text(),
    categoryPathJson: text().notNull().default('[]'),
    state: text({
        enum: [
            'pending',
            'queued',
            'running',
            'succeeded',
            'failed',
            'skipped',
        ],
    }).notNull(),
    attemptCount: integer().notNull().default(0),
    maxAttempts: integer().notNull(),
    feedId: integer(),
    categoryId: integer(),
    errorClass: text(),
    errorMessage: text(),
    startedAt: integer(),
    completedAt: integer(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
    customTitle: text(),
});
