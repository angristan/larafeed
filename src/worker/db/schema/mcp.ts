/** MCP connections. Their security events use `securityEvents` from auth.ts. */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export const mcpConnections = sqliteTable('mcp_connections', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    clientId: text().notNull(),
    createdAt: integer().notNull(),
    revokedAt: integer(),
});
