/**
 * Passkey sign-in: the authentication challenge, and the session it opens.
 */
import { and, eq, exists, gt, isNull } from 'drizzle-orm';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { passkeys, sessions, users } from '../db/schema';
import { AuthenticationFailed } from './errors';
import {
    activeUser,
    c,
    changedOne,
    changes,
    insertEvent,
    isActiveUser,
    type NewSession,
    one,
    passkeyFields,
    requireOneEach,
    sessionRow,
    userFields,
    withTransports,
} from './sql';

export const makeAuthenticationQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    return {
        issueAuthenticationChallenge: (input: {
            readonly id: number;
            readonly challengeHash: Uint8Array;
            readonly rpId: string;
            readonly origin: string;
            readonly now: number;
            readonly expiresAt: number;
        }) =>
            query(
                db.insert(c).values({
                    id: input.id,
                    purpose: 'authentication',
                    challengeHash: input.challengeHash,
                    expectedRpId: input.rpId,
                    expectedOrigin: input.origin,
                    expiresAt: input.expiresAt,
                    createdAt: input.now,
                }),
            ).pipe(Effect.asVoid),

        /** Consumes an authentication challenge for the passkey's user. */
        consumeAuthenticationChallenge: Effect.fn(
            'auth.challenge.consumeAuthentication',
        )(function* (input: {
            readonly challengeId: number;
            readonly credentialId: Uint8Array;
            readonly now: number;
        }) {
            const openChallenge = and(
                eq(c.id, input.challengeId),
                eq(c.purpose, 'authentication'),
                isNull(c.consumedAt),
                gt(c.expiresAt, input.now),
            );
            const usablePasskey = and(
                eq(passkeys.credentialId, input.credentialId),
                isNull(users.disabledAt),
            );
            const row = yield* query(
                db
                    .select({
                        challengeHash: c.challengeHash,
                        expectedRpId: c.expectedRpId,
                        expectedOrigin: c.expectedOrigin,
                        user: userFields,
                        passkey: passkeyFields,
                    })
                    .from(c)
                    .innerJoin(
                        passkeys,
                        eq(passkeys.credentialId, input.credentialId),
                    )
                    .innerJoin(users, eq(users.id, passkeys.userId))
                    .where(and(openChallenge, isNull(users.disabledAt)))
                    .get(),
            );
            if (row === undefined) return yield* new AuthenticationFailed();
            const consumed = yield* query(
                db
                    .update(c)
                    .set({ consumedAt: input.now })
                    .where(
                        and(
                            openChallenge,
                            exists(
                                db
                                    .select({ one })
                                    .from(passkeys)
                                    .innerJoin(
                                        users,
                                        eq(users.id, passkeys.userId),
                                    )
                                    .where(usablePasskey),
                            ),
                        ),
                    ),
            );
            if (changes(consumed) !== 1) {
                return yield* new AuthenticationFailed();
            }
            return {
                ...row,
                passkey: yield* withTransports(
                    'challenge.consumeAuthentication',
                    row.passkey,
                ),
            };
        }),

        /** Advances the passkey counter and opens a session, atomically. */
        completeAuthentication: (input: {
            readonly userId: number;
            readonly passkey: {
                readonly id: number;
                readonly credentialId: Uint8Array;
                readonly signCount: number;
            };
            readonly newSignCount: number;
            readonly backedUp: boolean;
            readonly session: NewSession;
            readonly eventId: number;
            readonly now: number;
        }) => {
            const { userId, passkey, session, now } = input;
            return batch([
                db
                    .update(passkeys)
                    .set({
                        signCount: input.newSignCount,
                        isBackedUp: input.backedUp,
                        lastUsedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(passkeys.credentialId, passkey.credentialId),
                            eq(passkeys.userId, userId),
                            eq(passkeys.signCount, passkey.signCount),
                            activeUser(db, userId),
                        ),
                    ),
                db.insert(sessions).select(
                    db
                        .select(sessionRow(userId, session, now))
                        .from(users)
                        .where(
                            and(
                                isActiveUser(userId),
                                changedOne,
                                exists(
                                    db
                                        .select({ one })
                                        .from(passkeys)
                                        .where(
                                            and(
                                                eq(
                                                    passkeys.credentialId,
                                                    passkey.credentialId,
                                                ),
                                                eq(passkeys.userId, userId),
                                                eq(
                                                    passkeys.signCount,
                                                    input.newSignCount,
                                                ),
                                                eq(passkeys.lastUsedAt, now),
                                            ),
                                        ),
                                ),
                            ),
                        ),
                ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId,
                        actorUserId: userId,
                        kind: 'authentication.succeeded',
                        metadata: { passkeyId: passkey.id },
                        now,
                    },
                    sessions,
                    and(
                        eq(sessions.id, session.id),
                        eq(sessions.userId, userId),
                        changedOne,
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach(
                        'authentication.complete',
                        () => new AuthenticationFailed(),
                    ),
                ),
            );
        },
    };
});
