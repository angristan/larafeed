/** The account, session, passkey, and token tables. */
import {
    customType,
    integer,
    sqliteTable,
    text,
} from 'drizzle-orm/sqlite-core';

/** A BLOB read as a Uint8Array: D1 returns BLOBs as ArrayBuffers or arrays. */
const bytes = customType<{
    data: Uint8Array;
    driverData: ArrayBuffer | ArrayLike<number>;
}>({
    dataType: () => 'blob',
    fromDriver: (value) => new Uint8Array(value),
});

export const users = sqliteTable('users', {
    id: integer().primaryKey(),
    webauthnUserHandle: bytes().notNull(),
    username: text().notNull(),
    email: text().notNull(),
    displayName: text().notNull(),
    isAdmin: integer({ mode: 'boolean' }).notNull().default(false),
    disabledAt: integer(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
    mcpEnabledAt: integer(),
});

export const passkeys = sqliteTable('passkeys', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    credentialId: bytes().notNull(),
    publicKey: bytes().notNull(),
    signCount: integer().notNull().default(0),
    transportsJson: text().notNull().default('[]'),
    aaguid: text(),
    name: text().notNull(),
    isBackedUp: integer({ mode: 'boolean' }).notNull().default(false),
    lastUsedAt: integer(),
    createdAt: integer().notNull(),
    updatedAt: integer().notNull(),
});

export const sessions = sqliteTable('sessions', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    tokenHash: bytes().notNull(),
    csrfTokenHash: bytes().notNull(),
    rotatedFromSessionId: integer(),
    expiresAt: integer().notNull(),
    lastSeenAt: integer().notNull(),
    revokedAt: integer(),
    createdAt: integer().notNull(),
});

export const userAccessLinks = sqliteTable('user_access_links', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    createdByUserId: integer(),
    purpose: text({ enum: ['enrollment', 'recovery'] }).notNull(),
    tokenHash: bytes().notNull(),
    expiresAt: integer().notNull(),
    consumedAt: integer(),
    revokedAt: integer(),
    createdAt: integer().notNull(),
});

export const webauthnChallenges = sqliteTable('webauthn_challenges', {
    id: integer().primaryKey(),
    userId: integer(),
    accessLinkId: integer(),
    purpose: text({
        enum: ['authentication', 'enrollment', 'recovery'],
    }).notNull(),
    challengeHash: bytes().notNull(),
    expectedRpId: text().notNull(),
    expectedOrigin: text().notNull(),
    expiresAt: integer().notNull(),
    consumedAt: integer(),
    createdAt: integer().notNull(),
});

export const securityEvents = sqliteTable('security_events', {
    id: integer().primaryKey(),
    userId: integer(),
    actorUserId: integer(),
    kind: text().notNull(),
    metadataJson: text().notNull().default('{}'),
    createdAt: integer().notNull(),
});

export const appTokens = sqliteTable('app_tokens', {
    id: integer().primaryKey(),
    userId: integer().notNull(),
    name: text().notNull(),
    tokenHash: bytes().notNull(),
    tokenPrefix: text().notNull(),
    scopesJson: text().notNull().default('[]'),
    lastUsedAt: integer(),
    expiresAt: integer(),
    revokedAt: integer(),
    createdAt: integer().notNull(),
    feverVerifierHash: bytes(),
});
