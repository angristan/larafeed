import type { AppTokenScope } from '@shared/schemas/auth';
import {
    and,
    asc,
    Column,
    desc,
    eq,
    exists,
    gt,
    inArray,
    is,
    isNotNull,
    isNull,
    lte,
    ne,
    notExists,
    or,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import {
    alias,
    type SQLiteColumn,
    type SQLiteTable,
} from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';

import { Database, type Db, insertRow, NULL, value } from '../db/database';
import {
    appTokens,
    passkeys,
    securityEvents,
    sessions,
    userAccessLinks,
    users,
    webauthnChallenges,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import {
    AccessLinkInvalid,
    AuthConflict,
    AuthenticationFailed,
    DevLoginUserNotFound,
    Forbidden,
    Unauthenticated,
} from './errors';

const c = webauthnChallenges;
const l = userAccessLinks;
const actor = alias(users, 'actor');

export const one = sql`1`;
/** The previous statement of the batch changed exactly one row. */
export const changedOne = sql`changes() = 1`;
/** A one-row source for an INSERT ... SELECT that reads no table. */
export const noTable = sql`(SELECT 1)`;

const invariant = (operation: string) => new InvariantError({ operation });

const userFields = {
    id: users.id,
    handle: users.webauthnUserHandle,
    username: users.username,
    email: users.email,
    displayName: users.displayName,
    isAdmin: users.isAdmin,
};
const passkeyFields = {
    id: passkeys.id,
    userId: passkeys.userId,
    credentialId: passkeys.credentialId,
    publicKey: passkeys.publicKey,
    signCount: passkeys.signCount,
    transportsJson: passkeys.transportsJson,
    aaguid: passkeys.aaguid,
    name: passkeys.name,
    backedUp: passkeys.isBackedUp,
    lastUsedAt: passkeys.lastUsedAt,
    createdAt: passkeys.createdAt,
};
/** The user fields an authenticated request needs. */
const requestUserFields = {
    id: users.id,
    username: users.username,
    displayName: users.displayName,
    isAdmin: users.isAdmin,
};
const tokenFields = {
    tokenId: appTokens.id,
    user: requestUserFields,
    scopesJson: appTokens.scopesJson,
    lastUsedAt: appTokens.lastUsedAt,
};

const parseJson = <A>(
    operation: string,
    json: string,
    valid: (value: unknown) => value is A,
) =>
    Effect.try({
        try: () => JSON.parse(json) as unknown,
        catch: () => invariant(operation),
    }).pipe(Effect.filterOrFail(valid, () => invariant(operation)));
const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');
const isScopes = (value: unknown): value is AppTokenScope[] =>
    isStrings(value) &&
    value.every((scope) => scope === 'google-reader' || scope === 'fever');

const withTransports = <R extends { readonly transportsJson: string }>(
    operation: string,
    { transportsJson, ...passkey }: R,
) =>
    parseJson(operation, transportsJson, isStrings).pipe(
        Effect.map((transports) => ({ ...passkey, transports })),
    );

export const changes = (result: D1Result) => result.meta.changes;

/**
 * Fails with `none()` when no statement changed a row, and with an
 * InvariantError unless each changed exactly one.
 */
export const requireOneEach =
    <E>(operation: string, none: () => E) =>
    (results: readonly D1Result[]): Effect.Effect<void, E | InvariantError> => {
        const counts = results.map(changes);
        if (counts.every((count) => count === 0)) return Effect.fail(none());
        return counts.every((count) => count === 1)
            ? Effect.void
            : Effect.fail(invariant(operation));
    };

type Field = number | string | null | SQLiteColumn;
const field = (input: Field) =>
    is(input, Column) ? input : input === null ? NULL : value(input);

/**
 * Records a security event, once per row of `from` that matches `where`:
 * the condition ties the event to the statement before it in the batch.
 * `noTable` as `from` records at most one event.
 */
export const insertEvent = (
    db: Db,
    event: {
        readonly id: number;
        readonly userId: Field;
        readonly actorUserId: Field;
        readonly kind: string;
        readonly metadata?: Record<string, unknown>;
        readonly now: number;
    },
    from: SQLiteTable | SQL,
    where: SQL | undefined,
) =>
    db.insert(securityEvents).select(
        db
            .select(
                insertRow({
                    id: value(event.id),
                    userId: field(event.userId),
                    actorUserId: field(event.actorUserId),
                    kind: value(event.kind),
                    metadataJson: value(JSON.stringify(event.metadata ?? {})),
                    createdAt: value(event.now),
                }),
            )
            .from(from)
            .where(where),
    );

export interface NewUser {
    readonly id: number;
    readonly handle: Uint8Array;
    readonly username: string;
    readonly email: string;
    readonly displayName: string;
    readonly isAdmin: boolean;
}

/** A users row, for `INSERT ... SELECT`. */
export const userRow = (user: NewUser, now: number) =>
    insertRow({
        id: value(user.id),
        webauthnUserHandle: value(user.handle),
        username: value(user.username),
        email: value(user.email),
        displayName: value(user.displayName),
        isAdmin: value(user.isAdmin ? 1 : 0),
        disabledAt: NULL,
        createdAt: value(now),
        updatedAt: value(now),
        mcpEnabledAt: NULL,
    });

/** A user_access_links row, for `INSERT ... SELECT`. */
export const accessLinkRow = (link: {
    readonly id: number;
    readonly userId: Field;
    readonly createdByUserId: Field;
    readonly purpose: 'enrollment' | 'recovery';
    readonly tokenHash: Uint8Array;
    readonly expiresAt: number;
    readonly now: number;
}) =>
    insertRow({
        id: value(link.id),
        userId: field(link.userId),
        createdByUserId: field(link.createdByUserId),
        purpose: value(link.purpose),
        tokenHash: value(link.tokenHash),
        expiresAt: value(link.expiresAt),
        consumedAt: NULL,
        revokedAt: NULL,
        createdAt: value(link.now),
    });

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

export interface NewSession {
    readonly id: number;
    readonly tokenHash: Uint8Array;
    readonly csrfTokenHash: Uint8Array;
    readonly expiresAt: number;
}

const sessionRow = (userId: number, session: NewSession, now: number) =>
    insertRow({
        id: value(session.id),
        userId: value(userId),
        tokenHash: value(session.tokenHash),
        csrfTokenHash: value(session.csrfTokenHash),
        rotatedFromSessionId: NULL,
        expiresAt: value(session.expiresAt),
        lastSeenAt: value(now),
        revokedAt: NULL,
        createdAt: value(now),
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
export type LinkOwner =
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
const isActiveUser = (userId: number) =>
    and(eq(users.id, userId), isNull(users.disabledAt));
const isActiveAdmin = (actorUserId: number) =>
    and(
        eq(actor.id, actorUserId),
        eq(actor.isAdmin, true),
        isNull(actor.disabledAt),
    );
const nocase = (column: SQLiteColumn, text: string) =>
    sql`${column} = ${text} COLLATE NOCASE`;

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const activeUser = (userId: number) =>
        exists(db.select({ one }).from(users).where(isActiveUser(userId)));
    const activeAdmin = (actorUserId: number) =>
        exists(
            db.select({ one }).from(actor).where(isActiveAdmin(actorUserId)),
        );

    const listPasskeysOf = (operation: string, userId: number) =>
        query(
            db
                .select(passkeyFields)
                .from(passkeys)
                .innerJoin(users, eq(users.id, passkeys.userId))
                .where(
                    and(eq(passkeys.userId, userId), isNull(users.disabledAt)),
                )
                .orderBy(passkeys.createdAt, passkeys.id),
        ).pipe(
            Effect.flatMap((rows) =>
                Effect.forEach(rows, (row) => withTransports(operation, row)),
            ),
        );
    const findUser = (where: SQL | undefined) =>
        query(db.select(userFields).from(users).where(where).get());

    // Built once: they run on every authenticated request.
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
    const liveToken = (now: number | Placeholder) =>
        and(
            isNull(appTokens.revokedAt),
            or(isNull(appTokens.expiresAt), gt(appTokens.expiresAt, now)),
            isNull(users.disabledAt),
        );
    const tokens = (where: SQL | undefined) =>
        db
            .select(tokenFields)
            .from(appTokens)
            .innerJoin(users, eq(users.id, appTokens.userId))
            .where(where);
    const tokenByHash = tokens(
        and(
            eq(appTokens.tokenHash, sql.placeholder('tokenHash')),
            liveToken(sql.placeholder('now')),
        ),
    ).prepare();
    const tokenByFeverVerifier = tokens(
        and(
            eq(appTokens.feverVerifierHash, sql.placeholder('verifierHash')),
            liveToken(sql.placeholder('now')),
        ),
    ).prepare();

    /** Checks the token's scope and records its use once per window. */
    const usedToken = Effect.fn('auth.appToken.use')(function* (
        operation: string,
        row: Awaited<ReturnType<typeof tokenByHash.get>> | undefined,
        requiredScope: AppTokenScope,
        input: {
            readonly now: number;
            readonly lastUsedThrottleCutoff: number;
            readonly where?: SQL;
        },
    ) {
        if (row === undefined) return yield* new AuthenticationFailed();
        const scopes = yield* parseJson(operation, row.scopesJson, isScopes);
        if (!scopes.includes(requiredScope)) {
            return yield* new AuthenticationFailed();
        }
        const { now, lastUsedThrottleCutoff } = input;
        if (
            row.lastUsedAt === null ||
            row.lastUsedAt <= lastUsedThrottleCutoff
        ) {
            yield* query(
                db
                    .update(appTokens)
                    .set({ lastUsedAt: now })
                    .where(
                        and(
                            eq(appTokens.id, row.tokenId),
                            isNull(appTokens.revokedAt),
                            input.where,
                            or(
                                isNull(appTokens.expiresAt),
                                gt(appTokens.expiresAt, now),
                            ),
                            or(
                                isNull(appTokens.lastUsedAt),
                                lte(
                                    appTokens.lastUsedAt,
                                    lastUsedThrottleCutoff,
                                ),
                            ),
                        ),
                    ),
            );
        }
        return { tokenId: row.tokenId, user: row.user, scopes };
    });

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
                            activeUser(userId),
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
                passkeys: yield* listPasskeysOf('access.find', row.user.id),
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
                const user = yield* findUser(isActiveUser(userId));
                if (user === undefined) return yield* new Forbidden();
                return {
                    user,
                    passkeys: yield* listPasskeysOf(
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

        /** The user's passkeys; Forbidden when the user is not active. */
        listPasskeys: Effect.fn('auth.passkey.list')(function* (
            userId: number,
        ) {
            const list = yield* listPasskeysOf('passkey.list', userId);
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
                    .where(and(eq(passkeys.userId, userId), activeUser(userId)))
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
                            activeUser(userId),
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

        /** Creates a user and their enrollment link, as an active admin. */
        createEnrollmentLink: Effect.fn('auth.access.createEnrollment')(
            function* (input: {
                readonly actorUserId: number;
                readonly user: NewUser;
                readonly linkId: number;
                readonly tokenHash: Uint8Array;
                readonly eventId: number;
                readonly now: number;
                readonly expiresAt: number;
            }) {
                const { actorUserId, user, linkId, now } = input;
                const duplicate = yield* query(
                    db
                        .select({ id: users.id })
                        .from(users)
                        .where(
                            or(
                                nocase(users.username, user.username),
                                nocase(users.email, user.email),
                            ),
                        )
                        .get(),
                );
                if (duplicate !== undefined) return yield* new AuthConflict();
                return yield* batch([
                    db
                        .insert(users)
                        .select(
                            db
                                .select(userRow(user, now))
                                .from(actor)
                                .where(isActiveAdmin(actorUserId)),
                        ),
                    db.insert(l).select(
                        db
                            .select(
                                accessLinkRow({
                                    id: linkId,
                                    userId: users.id,
                                    createdByUserId: actorUserId,
                                    purpose: 'enrollment',
                                    tokenHash: input.tokenHash,
                                    expiresAt: input.expiresAt,
                                    now,
                                }),
                            )
                            .from(users)
                            .where(
                                and(
                                    eq(users.id, user.id),
                                    changedOne,
                                    activeAdmin(actorUserId),
                                ),
                            ),
                    ),
                    insertEvent(
                        db,
                        {
                            id: input.eventId,
                            userId: user.id,
                            actorUserId,
                            kind: 'access.enrollment_created',
                            metadata: { linkId },
                            now,
                        },
                        l,
                        and(
                            eq(l.id, linkId),
                            eq(l.userId, user.id),
                            changedOne,
                            activeAdmin(actorUserId),
                        ),
                    ),
                ]).pipe(
                    Effect.flatMap(
                        requireOneEach(
                            'access.createEnrollment',
                            () => new Forbidden(),
                        ),
                    ),
                );
            },
        ),

        /** Creates a recovery link for an active user, as an active admin. */
        createRecoveryLink: (input: {
            readonly actorUserId: number;
            readonly targetUserId: number;
            readonly linkId: number;
            readonly tokenHash: Uint8Array;
            readonly eventId: number;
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
                                createdByUserId: input.actorUserId,
                                purpose: 'recovery',
                                tokenHash: input.tokenHash,
                                expiresAt: input.expiresAt,
                                now: input.now,
                            }),
                        )
                        .from(users)
                        .where(
                            and(
                                isActiveUser(input.targetUserId),
                                activeAdmin(input.actorUserId),
                            ),
                        ),
                ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: input.targetUserId,
                        actorUserId: input.actorUserId,
                        kind: 'access.recovery_created',
                        metadata: { linkId: input.linkId },
                        now: input.now,
                    },
                    l,
                    and(
                        eq(l.id, input.linkId),
                        eq(l.userId, input.targetUserId),
                        changedOne,
                        activeAdmin(input.actorUserId),
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach(
                        'access.createRecovery',
                        () => new NotFound(),
                    ),
                ),
            ),

        /** Revokes an unused access link, as an active admin. */
        revokeAccessLink: (input: {
            readonly actorUserId: number;
            readonly linkId: number;
            readonly eventId: number;
            readonly now: number;
        }) =>
            batch([
                db
                    .update(l)
                    .set({ revokedAt: input.now })
                    .where(
                        and(
                            eq(l.id, input.linkId),
                            isNull(l.consumedAt),
                            isNull(l.revokedAt),
                            activeAdmin(input.actorUserId),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: l.userId,
                        actorUserId: input.actorUserId,
                        kind: 'access.revoked',
                        metadata: { linkId: input.linkId },
                        now: input.now,
                    },
                    l,
                    and(
                        eq(l.id, input.linkId),
                        eq(l.revokedAt, input.now),
                        changedOne,
                        activeAdmin(input.actorUserId),
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach('access.revoke', () => new NotFound()),
                ),
            ),

        /** The user's live app tokens, newest first. */
        listAppTokens: Effect.fn('auth.appToken.list')(function* (
            userId: number,
        ) {
            const [active, rows] = yield* batch([
                db
                    .select({ id: users.id })
                    .from(users)
                    .where(isActiveUser(userId)),
                db
                    .select({
                        id: appTokens.id,
                        name: appTokens.name,
                        prefix: appTokens.tokenPrefix,
                        scopesJson: appTokens.scopesJson,
                        createdAt: appTokens.createdAt,
                        lastUsedAt: appTokens.lastUsedAt,
                        expiresAt: appTokens.expiresAt,
                    })
                    .from(appTokens)
                    .where(
                        and(
                            eq(appTokens.userId, userId),
                            isNull(appTokens.revokedAt),
                        ),
                    )
                    .orderBy(desc(appTokens.createdAt), desc(appTokens.id)),
            ]);
            if (active.length === 0) return yield* new Forbidden();
            return yield* Effect.forEach(rows, ({ scopesJson, ...token }) =>
                parseJson('appToken.list', scopesJson, isScopes).pipe(
                    Effect.map((scopes) => ({ ...token, scopes })),
                ),
            );
        }),

        createAppToken: (input: {
            readonly userId: number;
            readonly token: {
                readonly id: number;
                readonly name: string;
                readonly prefix: string;
                readonly scopes: readonly AppTokenScope[];
                readonly expiresAt: number | null;
            };
            readonly tokenHash: Uint8Array;
            readonly feverVerifierHash: Uint8Array | null;
            readonly eventId: number;
            readonly now: number;
        }) =>
            batch([
                db.insert(appTokens).select(
                    db
                        .select(
                            insertRow({
                                id: value(input.token.id),
                                userId: users.id,
                                name: value(input.token.name),
                                tokenHash: value(input.tokenHash),
                                tokenPrefix: value(input.token.prefix),
                                scopesJson: value(
                                    JSON.stringify(input.token.scopes),
                                ),
                                lastUsedAt: NULL,
                                expiresAt: value(input.token.expiresAt),
                                revokedAt: NULL,
                                createdAt: value(input.now),
                                feverVerifierHash: value(
                                    input.feverVerifierHash,
                                ),
                            }),
                        )
                        .from(users)
                        .where(isActiveUser(input.userId)),
                ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: input.userId,
                        actorUserId: input.userId,
                        kind: 'app_token.created',
                        metadata: {
                            tokenId: input.token.id,
                            scopes: input.token.scopes,
                        },
                        now: input.now,
                    },
                    appTokens,
                    and(
                        eq(appTokens.id, input.token.id),
                        eq(appTokens.userId, input.userId),
                        changedOne,
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach('appToken.create', () => new Forbidden()),
                ),
            ),

        revokeAppToken: (input: {
            readonly userId: number;
            readonly tokenId: number;
            readonly eventId: number;
            readonly now: number;
        }) =>
            batch([
                db
                    .update(appTokens)
                    .set({ revokedAt: input.now })
                    .where(
                        and(
                            eq(appTokens.id, input.tokenId),
                            eq(appTokens.userId, input.userId),
                            isNull(appTokens.revokedAt),
                            activeUser(input.userId),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: input.userId,
                        actorUserId: input.userId,
                        kind: 'app_token.revoked',
                        metadata: { tokenId: input.tokenId },
                        now: input.now,
                    },
                    appTokens,
                    and(
                        eq(appTokens.id, input.tokenId),
                        eq(appTokens.userId, input.userId),
                        eq(appTokens.revokedAt, input.now),
                        changedOne,
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach('appToken.revoke', () => new NotFound()),
                ),
            ),

        /**
         * The live app token with `tokenHash` and `requiredScope`, owned by
         * `username` when given.
         */
        authenticateAppToken: Effect.fn('auth.appToken.authenticate')(
            function* (input: {
                readonly username?: string;
                readonly tokenHash: Uint8Array;
                readonly requiredScope: AppTokenScope;
                readonly now: number;
                readonly lastUsedThrottleCutoff: number;
            }) {
                const { username, tokenHash, now } = input;
                const row = yield* query(
                    username === undefined
                        ? tokenByHash.get({ tokenHash, now })
                        : tokens(
                              and(
                                  nocase(users.username, username),
                                  eq(appTokens.tokenHash, tokenHash),
                                  liveToken(now),
                              ),
                          ).get(),
                );
                return yield* usedToken(
                    'appToken.authenticate',
                    row,
                    input.requiredScope,
                    input,
                );
            },
        ),

        /** Like `authenticateAppToken`, for a Fever API key verifier. */
        authenticateFeverVerifier: Effect.fn('auth.appToken.authenticateFever')(
            function* (input: {
                readonly verifierHash: Uint8Array;
                readonly now: number;
                readonly lastUsedThrottleCutoff: number;
            }) {
                const { verifierHash, now } = input;
                const row = yield* query(
                    tokenByFeverVerifier.get({ verifierHash, now }),
                );
                return yield* usedToken(
                    'appToken.authenticateFever',
                    row,
                    'fever',
                    {
                        ...input,
                        where: eq(appTokens.feverVerifierHash, verifierHash),
                    },
                );
            },
        ),

        /** Local development login only. Finds an enabled user. */
        findDevLoginUser: (username: string) =>
            findUser(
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

export class AuthRepository extends Context.Service<AuthRepository>()(
    'larafeed/AuthRepository',
    { make },
) {
    static readonly layer = Layer.effect(AuthRepository, make);
}

type Operations = AuthRepository['Service'];
/** A user, with the passkeys a new registration must exclude. */
export type RegistrationUser = Effect.Success<
    ReturnType<Operations['findUserRegistrationContext']>
>;
export type PasskeyRecord = Effect.Success<
    ReturnType<Operations['listPasskeys']>
>[number];
