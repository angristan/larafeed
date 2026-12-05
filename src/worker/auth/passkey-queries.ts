/** A signed-in user's passkeys: the list, and deleting one. */
import { and, eq, exists, ne, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { passkeys, users } from '../db/schema';
import { NotFound } from '../errors';
import { AuthConflict, Forbidden } from './errors';
import {
    activeUser,
    changedOne,
    insertEvent,
    isActiveUser,
    listPasskeysOf,
    one,
    requireOneEach,
} from './sql';

export const makePasskeyQueries = Effect.gen(function* () {
    const database = yield* Database;
    const { db, query, batch } = database;

    return {
        /** The user's passkeys; Forbidden when the user is not active. */
        listPasskeys: Effect.fn('auth.passkey.list')(function* (
            userId: number,
        ) {
            const list = yield* listPasskeysOf(
                database,
                'passkey.list',
                userId,
            );
            if (list.length > 0) return list;
            const user = yield* query(
                db
                    .select({ id: users.id })
                    .from(users)
                    .where(isActiveUser(userId))
                    .get(),
            );
            return user === undefined ? yield* new Forbidden() : list;
        }),

        /** Deletes a passkey, unless it is the user's last one. */
        deletePasskey: Effect.fn('auth.passkey.delete')(function* (input: {
            readonly userId: number;
            readonly passkeyId: number;
            readonly eventId: number;
            readonly now: number;
        }) {
            const { userId, passkeyId, now } = input;
            const state = yield* query(
                db
                    .select({
                        target: sql<number>`SUM(CASE WHEN ${passkeys.id} = ${passkeyId} THEN 1 ELSE 0 END)`,
                        total: sql<number>`COUNT(*)`,
                    })
                    .from(passkeys)
                    .where(
                        and(
                            eq(passkeys.userId, userId),
                            activeUser(db, userId),
                        ),
                    )
                    .get(),
            );
            if (state?.target !== 1) return yield* new NotFound();
            if (state.total <= 1) return yield* new AuthConflict();
            // The first statement stamps the passkey with `now`; the others
            // act only on a passkey with that stamp.
            const stamped = and(
                eq(passkeys.id, passkeyId),
                eq(passkeys.userId, userId),
                eq(passkeys.updatedAt, now),
            );
            const other = alias(passkeys, 'other');
            return yield* batch([
                db
                    .update(passkeys)
                    .set({ updatedAt: now })
                    .where(
                        and(
                            eq(passkeys.id, passkeyId),
                            eq(passkeys.userId, userId),
                            exists(
                                db
                                    .select({ one })
                                    .from(other)
                                    .where(
                                        and(
                                            eq(other.userId, userId),
                                            ne(other.id, passkeyId),
                                        ),
                                    ),
                            ),
                            activeUser(db, userId),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId,
                        actorUserId: userId,
                        kind: 'passkey.deleted',
                        metadata: { passkeyId },
                        now,
                    },
                    passkeys,
                    and(stamped, changedOne),
                ),
                db.delete(passkeys).where(stamped),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach('passkey.delete', () => new AuthConflict()),
                ),
            );
        }),
    };
});
