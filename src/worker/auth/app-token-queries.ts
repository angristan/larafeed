/** App tokens for the reader protocols: management and authentication. */
import type { AppTokenScope } from '@shared/schemas/auth';
import {
    and,
    desc,
    eq,
    gt,
    isNull,
    lte,
    or,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import { Effect } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import { appTokens, users } from '../db/schema';
import { NotFound } from '../errors';
import { AuthenticationFailed, Forbidden } from './errors';
import {
    activeUser,
    changedOne,
    insertEvent,
    isActiveUser,
    isStrings,
    nocase,
    parseJson,
    requestUserFields,
    requireOneEach,
} from './sql';

const tokenFields = {
    tokenId: appTokens.id,
    user: requestUserFields,
    scopesJson: appTokens.scopesJson,
    lastUsedAt: appTokens.lastUsedAt,
};
const isScopes = (value: unknown): value is AppTokenScope[] =>
    isStrings(value) &&
    value.every((scope) => scope === 'google-reader' || scope === 'fever');

export const makeAppTokenQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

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
    // Built once: they run on every protocol request.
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
                            activeUser(db, input.userId),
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
    };
});
