/**
 * Passkey registration through an access link: an enrollment or recovery
 * link, or the link a signed-in user's registration issues for itself.
 */
import { and, eq, exists, gt, inArray, isNull } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { Effect } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import { passkeys, sessions, users } from '../db/schema';
import { AccessLinkInvalid, Forbidden } from './errors';
import {
    accessLinkRow,
    c,
    changedOne,
    changes,
    findUser,
    insertEvent,
    invariant,
    isActiveUser,
    l,
    listPasskeysOf,
    type NewSession,
    one,
    requireOneEach,
    sessionRow,
    userFields,
} from './sql';

/** A challenge for the access link selected as `l`. */
const challengeRow = (challenge: {
    readonly id: number;
    readonly challengeHash: Uint8Array;
    readonly rpId: string;
    readonly origin: string;
    readonly now: number;
    readonly expiresAt: number;
}) =>
    insertRow({
        id: value(challenge.id),
        userId: l.userId,
        accessLinkId: l.id,
        purpose: l.purpose,
        challengeHash: value(challenge.challengeHash),
        expectedRpId: value(challenge.rpId),
        expectedOrigin: value(challenge.origin),
        expiresAt: value(challenge.expiresAt),
        consumedAt: NULL,
        createdAt: value(challenge.now),
    });

export interface NewPasskey {
    readonly id: number;
    readonly credentialId: Uint8Array;
    readonly publicKey: Uint8Array;
    readonly signCount: number;
    readonly transports: readonly string[];
    readonly aaguid: string | null;
    readonly name: string;
    readonly backedUp: boolean;
}

/** How a registration proves it owns its access link. */
type LinkOwner =
    | { readonly accessTokenHash: Uint8Array }
    | { readonly authenticatedUserId: number };

/** Usable access links: neither consumed, revoked, nor expired. */
const openLink = (now: number) =>
    and(isNull(l.consumedAt), isNull(l.revokedAt), gt(l.expiresAt, now));
const linkOwnedBy = (owner: LinkOwner) =>
    'accessTokenHash' in owner
        ? eq(l.tokenHash, owner.accessTokenHash)
        : and(
              eq(l.createdByUserId, owner.authenticatedUserId),
              eq(l.userId, owner.authenticatedUserId),
          );
const linkFailure = (owner: LinkOwner) =>
    'accessTokenHash' in owner ? new AccessLinkInvalid() : new Forbidden();

export const makeRegistrationQueries = Effect.gen(function* () {
    const database = yield* Database;
    const { db, query, batch } = database;

    return {
        /** The user and passkeys an access link registers a passkey for. */
        findAccessContext: Effect.fn('auth.access.find')(function* (input: {
            readonly tokenHash: Uint8Array;
            readonly now: number;
        }) {
            const row = yield* query(
                db
                    .select({
                        linkId: l.id,
                        purpose: l.purpose,
                        user: userFields,
                    })
                    .from(l)
                    .innerJoin(users, eq(users.id, l.userId))
                    .where(
                        and(
                            eq(l.tokenHash, input.tokenHash),
                            openLink(input.now),
                            isNull(users.disabledAt),
                        ),
                    )
                    .get(),
            );
            if (row === undefined) return yield* new AccessLinkInvalid();
            return {
                ...row,
                passkeys: yield* listPasskeysOf(
                    database,
                    'access.find',
                    row.user.id,
                ),
            };
        }),

        issueAccessChallenge: (input: {
            readonly id: number;
            readonly linkId: number;
            readonly challengeHash: Uint8Array;
            readonly rpId: string;
            readonly origin: string;
            readonly now: number;
            readonly expiresAt: number;
        }) =>
            query(
                db.insert(c).select(
                    db
                        .select(challengeRow(input))
                        .from(l)
                        .innerJoin(users, eq(users.id, l.userId))
                        .where(
                            and(
                                eq(l.id, input.linkId),
                                openLink(input.now),
                                isNull(users.disabledAt),
                            ),
                        ),
                ),
            ).pipe(
                Effect.flatMap((result) =>
                    changes(result) === 1
                        ? Effect.void
                        : Effect.fail(new AccessLinkInvalid()),
                ),
            ),

        /** The signed-in user and passkeys, to register another passkey. */
        findUserRegistrationContext: Effect.fn('auth.registration.findUser')(
            function* (userId: number) {
                const user = yield* findUser(database, isActiveUser(userId));
                if (user === undefined) return yield* new Forbidden();
                return {
                    user,
                    passkeys: yield* listPasskeysOf(
                        database,
                        'registration.findUserContext',
                        userId,
                    ),
                };
            },
        ),

        /**
         * Issues a registration challenge for a signed-in user, with an
         * enrollment link of their own that the registration consumes.
         */
        issueAuthenticatedRegistrationChallenge: (input: {
            readonly linkId: number;
            readonly linkTokenHash: Uint8Array;
            readonly challengeId: number;
            readonly userId: number;
            readonly challengeHash: Uint8Array;
            readonly rpId: string;
            readonly origin: string;
            readonly now: number;
            readonly expiresAt: number;
        }) =>
            batch([
                db.insert(l).select(
                    db
                        .select(
                            accessLinkRow({
                                id: input.linkId,
                                userId: users.id,
                                createdByUserId: users.id,
                                purpose: 'enrollment',
                                tokenHash: input.linkTokenHash,
                                expiresAt: input.expiresAt,
                                now: input.now,
                            }),
                        )
                        .from(users)
                        .where(isActiveUser(input.userId)),
                ),
                db.insert(c).select(
                    db
                        .select(
                            challengeRow({ ...input, id: input.challengeId }),
                        )
                        .from(l)
                        .where(
                            and(
                                eq(l.id, input.linkId),
                                eq(l.userId, input.userId),
                                eq(l.createdByUserId, input.userId),
                                openLink(input.now),
                            ),
                        ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach(
                        'challenge.issueAuthenticatedRegistration',
                        () => new Forbidden(),
                    ),
                ),
            ),

        /** Consumes a registration challenge whose link `owner` holds. */
        consumeRegistrationChallenge: Effect.fn(
            'auth.challenge.consumeRegistration',
        )(function* (input: {
            readonly challengeId: number;
            readonly now: number;
            readonly owner: LinkOwner;
        }) {
            const { owner, now } = input;
            const openChallenge = and(
                eq(c.id, input.challengeId),
                isNull(c.consumedAt),
                gt(c.expiresAt, now),
            );
            const row = yield* query(
                db
                    .select({
                        accessLinkId: l.id,
                        purpose: l.purpose,
                        challengeHash: c.challengeHash,
                        expectedRpId: c.expectedRpId,
                        expectedOrigin: c.expectedOrigin,
                        user: userFields,
                    })
                    .from(c)
                    .innerJoin(l, eq(l.id, c.accessLinkId))
                    .innerJoin(
                        users,
                        and(eq(users.id, c.userId), eq(users.id, l.userId)),
                    )
                    .where(
                        and(
                            openChallenge,
                            inArray(c.purpose, ['enrollment', 'recovery']),
                            openLink(now),
                            isNull(users.disabledAt),
                            linkOwnedBy(owner),
                        ),
                    )
                    .get(),
            );
            if (row === undefined) return yield* linkFailure(owner);
            const consumed = yield* query(
                db
                    .update(c)
                    .set({ consumedAt: now })
                    .where(
                        and(
                            openChallenge,
                            exists(
                                db
                                    .select({ one })
                                    .from(l)
                                    .innerJoin(users, eq(users.id, l.userId))
                                    .where(
                                        and(
                                            eq(l.id, c.accessLinkId),
                                            eq(l.userId, c.userId),
                                            openLink(now),
                                            isNull(users.disabledAt),
                                            linkOwnedBy(owner),
                                        ),
                                    ),
                            ),
                        ),
                    ),
            );
            if (changes(consumed) !== 1) return yield* linkFailure(owner);
            return row;
        }),

        /**
         * Stores the passkey and consumes the access link, atomically. A
         * recovery revokes the user's sessions; `session` signs them in.
         */
        completeRegistration: Effect.fn('auth.registration.complete')(
            function* (input: {
                readonly accessLinkId: number;
                readonly purpose: 'enrollment' | 'recovery';
                readonly userId: number;
                readonly owner: LinkOwner;
                readonly passkey: NewPasskey;
                readonly session?: NewSession;
                readonly eventId: number;
                readonly now: number;
            }) {
                const { accessLinkId, purpose, userId, passkey, now } = input;
                const usableLink = and(
                    eq(l.id, accessLinkId),
                    eq(l.userId, userId),
                    eq(l.purpose, purpose),
                    openLink(now),
                    linkOwnedBy(input.owner),
                );
                const consumedLink = and(
                    eq(l.id, accessLinkId),
                    eq(l.userId, userId),
                    eq(l.consumedAt, now),
                );
                const passkeyStored = exists(
                    db
                        .select({ one })
                        .from(passkeys)
                        .where(
                            and(
                                eq(passkeys.id, passkey.id),
                                eq(passkeys.userId, userId),
                            ),
                        ),
                );
                const statements: BatchItem<'sqlite'>[] = [
                    db.insert(passkeys).select(
                        db
                            .select(
                                insertRow({
                                    id: value(passkey.id),
                                    userId: l.userId,
                                    credentialId: value(passkey.credentialId),
                                    publicKey: value(passkey.publicKey),
                                    signCount: value(passkey.signCount),
                                    transportsJson: value(
                                        JSON.stringify(passkey.transports),
                                    ),
                                    aaguid: value(passkey.aaguid),
                                    name: value(passkey.name),
                                    isBackedUp: value(passkey.backedUp ? 1 : 0),
                                    lastUsedAt: NULL,
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(l)
                            .where(usableLink),
                    ),
                    db
                        .update(l)
                        .set({ consumedAt: now })
                        .where(and(usableLink, changedOne, passkeyStored)),
                ];
                if (purpose === 'recovery') {
                    // A recovery signs the user out everywhere.
                    statements.push(
                        db
                            .update(sessions)
                            .set({ revokedAt: now })
                            .where(
                                and(
                                    eq(sessions.userId, userId),
                                    isNull(sessions.revokedAt),
                                    changedOne,
                                ),
                            ),
                    );
                }
                if (input.session !== undefined) {
                    statements.push(
                        db.insert(sessions).select(
                            db
                                .select(sessionRow(userId, input.session, now))
                                .from(users)
                                .where(
                                    and(
                                        isActiveUser(userId),
                                        exists(
                                            db
                                                .select({ one })
                                                .from(l)
                                                .where(consumedLink),
                                        ),
                                    ),
                                ),
                        ),
                    );
                }
                statements.push(
                    insertEvent(
                        db,
                        {
                            id: input.eventId,
                            userId,
                            actorUserId: userId,
                            kind:
                                purpose === 'recovery'
                                    ? 'recovery.completed'
                                    : 'passkey.registered',
                            metadata: {
                                accessLinkId,
                                passkeyId: passkey.id,
                            },
                            now,
                        },
                        l,
                        and(consumedLink, passkeyStored),
                    ),
                );
                const counts = (
                    (yield* batch(
                        statements as [
                            BatchItem<'sqlite'>,
                            ...BatchItem<'sqlite'>[],
                        ],
                    )) as D1Result[]
                ).map(changes);
                if (counts[0] === 0 && counts[1] === 0) {
                    return yield* linkFailure(input.owner);
                }
                // The session revocation may change any number of rows.
                if (purpose === 'recovery') counts.splice(2, 1);
                if (!counts.every((count) => count === 1)) {
                    return yield* invariant('registration.complete');
                }
            },
        ),
    };
});
