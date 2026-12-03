/** AI summaries of entries, and the leases that stop duplicate generation. */
import {
    integer,
    primaryKey,
    sqliteTable,
    text,
} from 'drizzle-orm/sqlite-core';

import { bytes } from './columns';

export const entrySummaries = sqliteTable('entry_summaries', {
    id: integer().primaryKey(),
    entryId: integer().notNull(),
    requestedByUserId: integer(),
    jobId: integer(),
    contentHash: bytes().notNull(),
    model: text().notNull(),
    promptVersion: text().notNull(),
    summaryHtml: text().notNull(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

export const entrySummaryGenerationLeases = sqliteTable(
    'entry_summary_generation_leases',
    {
        entryId: integer().notNull(),
        contentHash: bytes().notNull(),
        model: text().notNull(),
        promptVersion: text().notNull(),
        leaseToken: integer().notNull(),
        leaseExpiresAt: integer().notNull(),
        createdAt: integer().notNull(),
        updatedAt: integer().notNull(),
    },
    (table) => [
        primaryKey({
            columns: [
                table.entryId,
                table.contentHash,
                table.model,
                table.promptVersion,
            ],
        }),
    ],
);
