/**
 * The SQL vocabulary the auth queries share: table aliases, selected
 * fields, row builders, the security event insert, and the batch checks.
 */
import {
    and,
    Column,
    eq,
    exists,
    is,
    isNull,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SQLiteColumn, SQLiteTable } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { type Database, type Db, insertRow, NULL, value } from '../db/database';
import {
    passkeys,
    securityEvents,
    userAccessLinks,
    users,
    webauthnChallenges,
} from '../db/schema';
import { InvariantError } from '../errors';

export const c = webauthnChallenges;
export const l = userAccessLinks;

export const one = sql`1`;
/** The previous statement of the batch changed exactly one row. */
export const changedOne = sql`changes() = 1`;
/** A one-row source for an INSERT ... SELECT that reads no table. */
export const noTable = sql`(SELECT 1)`;

export const invariant = (operation: string) =>
    new InvariantError({ operation });

export const userFields = {
    id: users.id,
    handle: users.webauthnUserHandle,
    username: users.username,
    email: users.email,
    displayName: users.displayName,
    isAdmin: users.isAdmin,
};
export const passkeyFields = {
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
export const requestUserFields = {
    id: users.id,
    username: users.username,
    displayName: users.displayName,
    isAdmin: users.isAdmin,
};

export const parseJson = <A>(
    operation: string,
    json: string,
    valid: (value: unknown) => value is A,
) =>
    Effect.try({
        try: () => JSON.parse(json) as unknown,
        catch: () => invariant(operation),
    }).pipe(Effect.filterOrFail(valid, () => invariant(operation)));
export const isStrings = (value: unknown): value is string[] =>
    Array.isArray(value) && value.every((item) => typeof item === 'string');

export const withTransports = <R extends { readonly transportsJson: string }>(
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

export interface NewSession {
    readonly id: number;
    readonly tokenHash: Uint8Array;
    readonly csrfTokenHash: Uint8Array;
    readonly expiresAt: number;
}

export const sessionRow = (userId: number, session: NewSession, now: number) =>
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

export const isActiveUser = (userId: number) =>
    and(eq(users.id, userId), isNull(users.disabledAt));
export const nocase = (column: SQLiteColumn, text: string) =>
    sql`${column} = ${text} COLLATE NOCASE`;

export const activeUser = (db: Db, userId: number) =>
    exists(db.select({ one }).from(users).where(isActiveUser(userId)));

/** The passkeys of an enabled user, oldest first. */
export const listPasskeysOf = (
    { db, query }: Database['Service'],
    operation: string,
    userId: number,
) =>
    query(
        db
            .select(passkeyFields)
            .from(passkeys)
            .innerJoin(users, eq(users.id, passkeys.userId))
            .where(and(eq(passkeys.userId, userId), isNull(users.disabledAt)))
            .orderBy(passkeys.createdAt, passkeys.id),
    ).pipe(
        Effect.flatMap((rows) =>
            Effect.forEach(rows, (row) => withTransports(operation, row)),
        ),
    );

export const findUser = (
    { db, query }: Database['Service'],
    where: SQL | undefined,
) => query(db.select(userFields).from(users).where(where).get());
