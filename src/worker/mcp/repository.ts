import { and, eq, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import { Database, inIds, insertRow, NULL, value } from '../db/database';
import {
    entries,
    entryContents,
    feedSubscriptions,
    mcpConnections,
    securityEvents,
    users,
} from '../db/schema';
import { InvariantError, StorageError } from '../errors';
import type { D1 } from '../infrastructure/d1';

/*
 * The per-user MCP opt-in (users.mcp_enabled_at) and one row per connected
 * client (mcp_connections). Every token carries its connection ID, so
 * revoking the row revokes every token of that client at once.
 */

const c = mcpConnections;
const u = users;

// Client IDs are attacker-chosen for dynamic and CIMD clients. Bound the
// stored value; the full ID stays in KV.
const boundedClientId = (clientId: string): string => clientId.slice(0, 512);

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;
    const nextId = generateSafeId().pipe(
        Effect.mapError(() => new InvariantError({ operation: 'mcp.id' })),
    );

    /** A security event, written only if the statement before changed a row. */
    const eventIfChanged = (input: {
        readonly id: number;
        readonly userId: number;
        readonly kind: string;
        readonly metadata: SQL;
        readonly now: number;
    }) =>
        db
            .insert(securityEvents)
            .select(
                sql`SELECT ${input.id}, ${input.userId}, ${input.userId}, ${input.kind}, ${input.metadata}, ${input.now} WHERE changes() = 1`,
            );
    const clientMetadata = (clientId: string) =>
        sql`json_object('clientId', ${boundedClientId(clientId)})`;

    // Built once: the consent page and the settings check access.
    const access = db
        .select({ enabledAt: u.mcpEnabledAt })
        .from(u)
        .where(and(eq(u.id, sql.placeholder('userId')), isNull(u.disabledAt)))
        .prepare();
    // Built once: the check runs before every MCP request.
    const activeConnection = db
        .select({ active: sql<number>`1` })
        .from(c)
        .innerJoin(u, eq(u.id, c.userId))
        .where(
            and(
                eq(c.id, sql.placeholder('connectionId')),
                eq(c.userId, sql.placeholder('userId')),
                isNull(c.revokedAt),
                isNull(u.disabledAt),
                isNotNull(u.mcpEnabledAt),
            ),
        )
        .prepare();

    return {
        /**
         * Whether the user may use MCP. A missing or disabled user has no
         * access, so deleted and suspended accounts lose MCP access with the
         * rest of their sessions.
         */
        hasAccess: Effect.fn('mcp.access.get')(function* (userId: number) {
            const user = yield* query(access.get({ userId }));
            return user !== undefined && user.enabledAt !== null;
        }),

        /**
         * Turns MCP access on or off. The user update only matches when the
         * value changes, so a repeated request records no security event.
         * Turning it off revokes every connection in one statement.
         */
        setEnabled: Effect.fn('mcp.access.set')(function* (
            userId: number,
            enabled: boolean,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const update = db
                .update(u)
                .set({
                    mcpEnabledAt: enabled ? now : null,
                    updatedAt: sql`max(${u.updatedAt}, ${now})`,
                })
                .where(
                    and(
                        eq(u.id, userId),
                        isNull(u.disabledAt),
                        enabled
                            ? isNull(u.mcpEnabledAt)
                            : isNotNull(u.mcpEnabledAt),
                    ),
                );
            const event = eventIfChanged({
                id: yield* nextId,
                userId,
                kind: enabled ? 'mcp.enabled' : 'mcp.disabled',
                metadata: sql`'{}'`,
                now,
            });
            if (enabled) {
                yield* batch([update, event]);
                return;
            }
            yield* batch([
                update,
                event,
                db
                    .update(c)
                    .set({ revokedAt: now })
                    .where(and(eq(c.userId, userId), isNull(c.revokedAt))),
            ]);
        }),

        /**
         * Records a connection for a user who has MCP on, with its security
         * event. Returns its ID, or null when access was turned off meanwhile.
         */
        createConnection: Effect.fn('mcp.connection.create')(function* (
            userId: number,
            clientId: string,
        ) {
            const connectionId = yield* nextId;
            const now = yield* Clock.currentTimeMillis;
            const [created] = yield* batch([
                db.insert(c).select(
                    db
                        .select(
                            insertRow({
                                id: value(connectionId),
                                userId: u.id,
                                clientId: value(boundedClientId(clientId)),
                                createdAt: value(now),
                                revokedAt: NULL,
                            }),
                        )
                        .from(u)
                        .where(
                            and(
                                eq(u.id, userId),
                                isNull(u.disabledAt),
                                isNotNull(u.mcpEnabledAt),
                            ),
                        ),
                ),
                eventIfChanged({
                    id: yield* nextId,
                    userId,
                    kind: 'mcp.client.authorized',
                    metadata: clientMetadata(clientId),
                    now,
                }),
            ]);
            return created.meta.changes === 1 ? connectionId : null;
        }),

        /**
         * Whether the connection is active and its user still has MCP on
         * and is not disabled.
         */
        isConnectionActive: Effect.fn('mcp.connection.check')(function* (
            userId: number,
            connectionId: number,
        ) {
            const row = yield* query(
                activeConnection.get({ userId, connectionId }),
            );
            return row !== undefined;
        }),

        /** IDs of the user's active connections, for the settings list. */
        activeConnectionIds: Effect.fn('mcp.connection.list')(function* (
            userId: number,
        ) {
            const rows = yield* query(
                db
                    .select({ id: c.id })
                    .from(c)
                    .where(and(eq(c.userId, userId), isNull(c.revokedAt))),
            );
            return new Set(rows.map((row) => row.id));
        }),

        /**
         * Revokes one connection and records the event. Every token tied to
         * it stops working with this write, before the KV grant is deleted.
         */
        revokeConnection: Effect.fn('mcp.connection.revoke')(function* (input: {
            readonly userId: number;
            readonly connectionId: number;
            readonly clientId: string;
        }) {
            const now = yield* Clock.currentTimeMillis;
            yield* batch([
                db
                    .update(c)
                    .set({ revokedAt: now })
                    .where(
                        and(
                            eq(c.id, input.connectionId),
                            eq(c.userId, input.userId),
                            isNull(c.revokedAt),
                        ),
                    ),
                eventIfChanged({
                    id: yield* nextId,
                    userId: input.userId,
                    kind: 'mcp.client.revoked',
                    metadata: clientMetadata(input.clientId),
                    now,
                }),
            ]);
        }),

        /**
         * The start of each owned entry's stored HTML, for list excerpts.
         * Reading a prefix keeps a page of excerpts to a few KB per entry.
         */
        contentPrefixes: Effect.fn('mcp.entries.excerpts')(function* (
            userId: number,
            entryIds: readonly number[],
            maxChars: number,
        ) {
            if (entryIds.length === 0) return new Map<number, string>();
            const rows = yield* query(
                db
                    .select({
                        entryId: entryContents.entryId,
                        html: sql<string>`substr(${entryContents.contentHtml}, 1, ${maxChars})`,
                    })
                    .from(entryContents)
                    .innerJoin(entries, eq(entries.id, entryContents.entryId))
                    .innerJoin(
                        feedSubscriptions,
                        and(
                            eq(feedSubscriptions.feedId, entries.feedId),
                            eq(feedSubscriptions.userId, userId),
                        ),
                    )
                    .where(inIds(entryContents.entryId, entryIds)),
            );
            return new Map(rows.map((row) => [row.entryId, row.html]));
        }),
    };
});

export class McpRepository extends Context.Service<McpRepository>()(
    'larafeed/McpRepository',
    { make },
) {
    static readonly layer = Layer.effect(McpRepository, make);
}

/**
 * The two reads test/local-seed.worker.test.ts makes, on the old D1 wrapper.
 * Delete once that test uses McpRepository.
 */
export const makeMcpRepository = (d1: D1) => ({
    getAccess: (userId: number) =>
        d1
            .first<{ enabled: number }>({
                sql: `SELECT mcp_enabled_at IS NOT NULL AS enabled FROM users
                      WHERE id = ? AND disabled_at IS NULL`,
                bindings: [userId],
            })
            .pipe(
                Effect.map((row) => ({ enabled: row?.enabled === 1 })),
                Effect.mapError((cause) => new StorageError({ cause })),
            ),
    activeConnectionIds: (userId: number) =>
        d1
            .all<{ id: number }>({
                sql: `SELECT id FROM mcp_connections
                      WHERE user_id = ? AND revoked_at IS NULL`,
                bindings: [userId],
            })
            .pipe(
                Effect.map(
                    ({ results }) => new Set(results.map((row) => row.id)),
                ),
                Effect.mapError((cause) => new StorageError({ cause })),
            ),
});
