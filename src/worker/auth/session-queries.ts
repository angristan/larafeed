/** Session lookups on each request, and sign-out. */
import { and, eq, gt, isNull, lte, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { sessions, users } from '../db/schema';
import { Unauthenticated } from './errors';
import {
    changedOne,
    changes,
    insertEvent,
    invariant,
    requestUserFields,
} from './sql';

export const makeSessionQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    // Built once: it runs on every authenticated request.
    const findSessionQuery = db
        .select({
            id: sessions.id,
            user: requestUserFields,
            csrfTokenHash: sessions.csrfTokenHash,
            expiresAt: sessions.expiresAt,
            lastSeenAt: sessions.lastSeenAt,
            createdAt: sessions.createdAt,
        })
        .from(sessions)
        .innerJoin(users, eq(users.id, sessions.userId))
        .where(
            and(
                eq(sessions.tokenHash, sql.placeholder('tokenHash')),
                isNull(sessions.revokedAt),
                gt(sessions.expiresAt, sql.placeholder('now')),
                gt(sessions.lastSeenAt, sql.placeholder('idleCutoff')),
                isNull(users.disabledAt),
            ),
        )
        .prepare();

    return {
        /**
         * The live session with `tokenHash`, unless idle since `idleCutoff`.
         * Records activity at most once per throttle window.
         */
        findSession: Effect.fn('auth.session.find')(function* (input: {
            readonly tokenHash: Uint8Array;
            readonly now: number;
            readonly idleCutoff: number;
            readonly lastSeenThrottleCutoff: number;
        }) {
            const { now, idleCutoff, lastSeenThrottleCutoff } = input;
            const session = yield* query(
                findSessionQuery.get({
                    tokenHash: input.tokenHash,
                    now,
                    idleCutoff,
                }),
            );
            if (session === undefined) return yield* new Unauthenticated();
            if (session.lastSeenAt <= lastSeenThrottleCutoff) {
                yield* query(
                    db
                        .update(sessions)
                        .set({ lastSeenAt: now })
                        .where(
                            and(
                                eq(sessions.id, session.id),
                                isNull(sessions.revokedAt),
                                gt(sessions.expiresAt, now),
                                gt(sessions.lastSeenAt, idleCutoff),
                                lte(
                                    sessions.lastSeenAt,
                                    lastSeenThrottleCutoff,
                                ),
                            ),
                        ),
                );
            }
            return session;
        }),

        revokeSession: (input: {
            readonly tokenHash: Uint8Array;
            readonly eventId: number;
            readonly now: number;
        }) =>
            batch([
                db
                    .update(sessions)
                    .set({ revokedAt: input.now })
                    .where(
                        and(
                            eq(sessions.tokenHash, input.tokenHash),
                            isNull(sessions.revokedAt),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: sessions.userId,
                        actorUserId: sessions.userId,
                        kind: 'session.revoked',
                        now: input.now,
                    },
                    sessions,
                    and(
                        eq(sessions.tokenHash, input.tokenHash),
                        eq(sessions.revokedAt, input.now),
                        changedOne,
                    ),
                ),
            ]).pipe(
                // An unknown or already revoked session changes nothing.
                Effect.flatMap(([revoked, recorded]) =>
                    changes(revoked) <= 1 &&
                    changes(recorded) === changes(revoked)
                        ? Effect.void
                        : Effect.fail(invariant('session.revoke')),
                ),
            ),
    };
});
