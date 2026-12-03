/** Each user's read, starred, archived, and filtered state per entry. */
import { integer, primaryKey, sqliteTable } from 'drizzle-orm/sqlite-core';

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
