/** MCP connections, and the security log they write to. */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const mcpConnections = sqliteTable('mcp_connections', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    clientId: text().notNull(),
    createdAt: integer().notNull(),
    revokedAt: integer(),
});

export const securityEvents = sqliteTable('security_events', {
    id: integer().primaryKey(),
    userId: integer(),
    actorUserId: integer(),
    kind: text().notNull(),
    metadataJson: text().notNull().default('{}'),
    createdAt: integer().notNull(),
});
