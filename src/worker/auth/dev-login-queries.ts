/** The local development login: user lookups and the session it opens. */
import { and, asc, eq, isNull, notExists } from 'drizzle-orm';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { sessions, users } from '../db/schema';
import { AuthConflict, DevLoginUserNotFound } from './errors';
import {
    changedOne,
    findUser,
    insertEvent,
    isActiveUser,
    type NewSession,
    type NewUser,
    nocase,
    noTable,
    one,
    requireOneEach,
    sessionRow,
    userRow,
} from './sql';

export const makeDevLoginQueries = Effect.gen(function* () {
    const database = yield* Database;
    const { db, query, batch } = database;

    return {
        /** Local development login only. Finds an enabled user. */
        findDevLoginUser: (username: string) =>
            findUser(
                database,
                and(nocase(users.username, username), isNull(users.disabledAt)),
            ),

        /** Local development login only. Counts all users. */
        countUsers: () => query(db.$count(users)),

        /** Local development login only. Lists enabled usernames. */
        listDevLoginUsernames: (limit: number) =>
            query(
                db
                    .select({ username: users.username })
                    .from(users)
                    .where(isNull(users.disabledAt))
                    .orderBy(asc(users.createdAt), asc(users.id))
                    .limit(limit),
            ).pipe(Effect.map((rows) => rows.map((row) => row.username))),

        /**
         * Local development login only. Stores a session for the user. With
         * `createUser`, first inserts the user, but only while no user exists.
         */
        completeDevLogin: Effect.fn('auth.devLogin.complete')(
            function* (input: {
                readonly user: NewUser;
                readonly createUser: boolean;
                readonly session: NewSession;
                readonly eventId: number;
                readonly now: number;
            }) {
                const { user, session, now } = input;
                const startSession = db.insert(sessions).select(
                    db
                        .select(sessionRow(user.id, session, now))
                        .from(users)
                        .where(isActiveUser(user.id)),
                );
                const recordEvent = insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: user.id,
                        actorUserId: user.id,
                        kind: 'authentication.dev_login_succeeded',
                        metadata: { createdUser: input.createUser },
                        now,
                    },
                    sessions,
                    and(
                        eq(sessions.id, session.id),
                        eq(sessions.userId, user.id),
                        changedOne,
                    ),
                );
                const results: D1Result[] = input.createUser
                    ? yield* batch([
                          db.insert(users).select(
                              db
                                  .select(userRow(user, now))
                                  .from(noTable)
                                  .where(
                                      notExists(db.select({ one }).from(users)),
                                  ),
                          ),
                          startSession,
                          recordEvent,
                      ])
                    : yield* batch([startSession, recordEvent]);
                if (input.createUser && results[0]?.meta.changes === 0) {
                    // Another request created a user first.
                    return yield* new AuthConflict();
                }
                // No change: the user was removed or disabled after the lookup.
                return yield* requireOneEach(
                    'devLogin.complete',
                    () => new DevLoginUserNotFound(),
                )(results);
            },
        ),
    };
});
