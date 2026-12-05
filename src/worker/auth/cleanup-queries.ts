/** Deletes old challenges, access links, sessions and security events. */
import {
    and,
    eq,
    inArray,
    isNotNull,
    isNull,
    lte,
    notExists,
    type SQL,
} from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { securityEvents, sessions } from '../db/schema';
import { c, l, one } from './sql';

export const makeCleanupQueries = Effect.gen(function* () {
    const { db, batch } = yield* Database;

    return {
        /** Deletes a bounded batch of each kind of retained record. */
        cleanupRetainedRecords: (input: {
            readonly expiredSessionCutoff: number;
            readonly revokedSessionCutoff: number;
            readonly challengeCutoff: number;
            readonly accessLinkCutoff: number;
            readonly securityEventCutoff: number;
            readonly batchSize: number;
        }) => {
            const oldest = <
                T extends
                    | typeof c
                    | typeof l
                    | typeof sessions
                    | typeof securityEvents,
            >(
                table: T,
                where: SQL | undefined,
                order: SQLiteColumn,
            ) =>
                db
                    .delete(table)
                    .where(
                        inArray(
                            table.id,
                            db
                                .select({ id: table.id })
                                .from(table)
                                .where(where)
                                .orderBy(order, table.id)
                                .limit(input.batchSize),
                        ),
                    );
            const unreferenced = notExists(
                db.select({ one }).from(c).where(eq(c.accessLinkId, l.id)),
            );
            const linkCutoff = input.accessLinkCutoff;
            return batch([
                oldest(
                    c,
                    and(
                        isNotNull(c.consumedAt),
                        lte(c.consumedAt, input.challengeCutoff),
                    ),
                    c.consumedAt,
                ),
                oldest(
                    c,
                    and(
                        isNull(c.consumedAt),
                        lte(c.expiresAt, input.challengeCutoff),
                    ),
                    c.expiresAt,
                ),
                oldest(
                    l,
                    and(
                        isNotNull(l.consumedAt),
                        lte(l.consumedAt, linkCutoff),
                        unreferenced,
                    ),
                    l.consumedAt,
                ),
                oldest(
                    l,
                    and(
                        isNotNull(l.revokedAt),
                        lte(l.revokedAt, linkCutoff),
                        unreferenced,
                    ),
                    l.revokedAt,
                ),
                oldest(
                    l,
                    and(
                        isNull(l.consumedAt),
                        isNull(l.revokedAt),
                        lte(l.expiresAt, linkCutoff),
                        unreferenced,
                    ),
                    l.expiresAt,
                ),
                oldest(
                    sessions,
                    and(
                        isNotNull(sessions.revokedAt),
                        lte(sessions.revokedAt, input.revokedSessionCutoff),
                    ),
                    sessions.revokedAt,
                ),
                oldest(
                    sessions,
                    and(
                        isNull(sessions.revokedAt),
                        lte(sessions.expiresAt, input.expiredSessionCutoff),
                    ),
                    sessions.expiresAt,
                ),
                oldest(
                    securityEvents,
                    lte(securityEvents.createdAt, input.securityEventCutoff),
                    securityEvents.createdAt,
                ),
            ]).pipe(Effect.asVoid);
        },
    };
});
