/**
 * App tokens for Google Reader and Fever clients: management, and the
 * authentication of each protocol request.
 */
import type { AppTokenScope, AuthUser } from '@shared/schemas/auth';
import { Effect } from 'effect';

import { ValidationError } from '../errors';
import { md5Hex } from './crypto';
import { AuthenticationFailed } from './errors';
import { AuthRepository } from './repository';
import type { AuthenticatedSession } from './session';
import { hash, now, safeId, token, validName } from './shared';

export const APP_TOKEN_LAST_USED_THROTTLE_MS = 15 * 60 * 1_000;

export interface AppTokenAuthenticationResult {
    readonly tokenId: number;
    readonly user: AuthUser;
    readonly scopes: readonly AppTokenScope[];
}

export const makeAppTokens = Effect.gen(function* () {
    const repository = yield* AuthRepository;

    const authenticateTokenHash = Effect.fn('auth.appToken.authenticateHash')(
        function* (input: {
            readonly username?: string;
            readonly plaintextToken: string;
            readonly requiredScope: AppTokenScope;
        }) {
            if (
                input.username === '' ||
                input.plaintextToken.length === 0 ||
                input.plaintextToken.length > 2048
            ) {
                return yield* new AuthenticationFailed();
            }
            const at = yield* now;
            const result = yield* repository.authenticateAppToken({
                ...(input.username === undefined
                    ? {}
                    : { username: input.username }),
                tokenHash: yield* hash(input.plaintextToken),
                requiredScope: input.requiredScope,
                now: at,
                lastUsedThrottleCutoff: at - APP_TOKEN_LAST_USED_THROTTLE_MS,
            });
            return result;
        },
    );

    return {
        listAppTokens: (session: AuthenticatedSession) =>
            repository
                .listAppTokens(session.user.id)
                .pipe(Effect.map((tokens) => ({ tokens }))),

        createAppToken: Effect.fn('auth.appToken.create')(function* (
            session: AuthenticatedSession,
            input: {
                readonly name: string;
                readonly scopes: readonly AppTokenScope[];
            },
        ) {
            if (
                !validName(input.name, 100) ||
                input.scopes.length === 0 ||
                input.scopes.length > 2 ||
                new Set(input.scopes).size !== input.scopes.length ||
                !input.scopes.every(
                    (scope) => scope === 'google-reader' || scope === 'fever',
                )
            ) {
                return yield* new ValidationError();
            }
            const at = yield* now;
            const plaintextToken = yield* token();
            const created = {
                id: yield* safeId(),
                name: input.name,
                prefix: plaintextToken.slice(0, 10),
                scopes: [...input.scopes],
                createdAt: at,
                lastUsedAt: null,
                expiresAt: null,
            };
            // Fever clients send MD5(username:token); store a hash of it.
            const feverVerifierHash = input.scopes.includes('fever')
                ? yield* hash(
                      md5Hex(`${session.user.username}:${plaintextToken}`),
                  )
                : null;
            yield* repository.createAppToken({
                userId: session.user.id,
                token: created,
                tokenHash: yield* hash(plaintextToken),
                feverVerifierHash,
                eventId: yield* safeId(),
                now: at,
            });
            return { token: created, plaintextToken };
        }),

        revokeAppToken: Effect.fn('auth.appToken.revoke')(function* (
            session: AuthenticatedSession,
            tokenId: number,
        ) {
            yield* repository.revokeAppToken({
                userId: session.user.id,
                tokenId,
                eventId: yield* safeId(),
                now: yield* now,
            });
        }),

        /** Google Reader ClientLogin: the username and its app token. */
        authenticateAppToken: (input: {
            readonly username: string;
            readonly plaintextToken: string;
            readonly requiredScope: AppTokenScope;
        }) => authenticateTokenHash(input),

        /** An app token alone, as sent with each protocol request. */
        authenticateAppTokenCredential: (input: {
            readonly plaintextToken: string;
            readonly requiredScope: AppTokenScope;
        }) => authenticateTokenHash(input),

        authenticateFeverApiKey: Effect.fn('auth.appToken.authenticateFever')(
            function* (apiKey: string) {
                if (!/^[0-9a-fA-F]{32}$/u.test(apiKey)) {
                    return yield* new AuthenticationFailed();
                }
                const at = yield* now;
                const result = yield* repository.authenticateFeverVerifier({
                    verifierHash: yield* hash(apiKey.toLowerCase()),
                    now: at,
                    lastUsedThrottleCutoff:
                        at - APP_TOKEN_LAST_USED_THROTTLE_MS,
                });
                return result;
            },
        ),
    };
});
