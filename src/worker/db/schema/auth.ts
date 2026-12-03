/** The account tables. */
import { blob, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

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
