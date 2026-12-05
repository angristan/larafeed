/**
 * What the sign-in and registration ceremonies share: the Turnstile check,
 * challenge fields, the cleanup they run first, and the session they open.
 */
import type { AuthUser } from '@shared/schemas/auth';
import { Effect } from 'effect';

import { ValidationError } from '../errors';
import type { AuthConfig } from './config';
import { AuthRepository, type NewSession } from './repository';
import { authUser, cookie, type SessionCookieMaterial } from './session';
import { hash, safeId, token } from './shared';
import { TurnstileInputError, type TurnstileValidator } from './turnstile';
import type { WebAuthn } from './webauthn';

export const AUTH_CLEANUP_BATCH_SIZE = 100;
export const EXPIRED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const REVOKED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const WEBAUTHN_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const ACCESS_LINK_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const SECURITY_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1_000;

export const TURNSTILE_ACTIONS = {
    authenticationOptions: 'authentication_options',
    authenticationVerify: 'authentication_verify',
    accessRegistrationOptions: 'registration_options',
    accessRegistrationVerify: 'registration_verify',
    passkeyRegistrationOptions: 'registration_options',
    passkeyRegistrationVerify: 'registration_verify',
} as const;

/** Turnstile and the remote address, for the ceremonies that check them. */
export interface HumanCheck {
    readonly turnstileToken?: string;
    readonly remoteIp?: string;
}

export interface AuthOptions {
    readonly config: AuthConfig;
    readonly webAuthn: WebAuthn;
    /** Required when the config enables Turnstile. */
    readonly turnstile?: TurnstileValidator;
}

export const challenge = (options: Record<string, unknown>) =>
    typeof options.challenge === 'string' && options.challenge.length > 0
        ? Effect.succeed(options.challenge)
        : Effect.fail(new ValidationError());

export const makeCeremony = ({ config, turnstile }: AuthOptions) =>
    Effect.gen(function* () {
        const repository = yield* AuthRepository;

        /** A new session's stored hashes and plaintext cookies. */
        const newSession = Effect.fn('auth.session.material')(function* (
            user: AuthUser,
            at: number,
        ) {
            const sessionToken = yield* token();
            const csrfToken = yield* token();
            const expiresAt = at + config.sessionTtlMs;
            const session: NewSession = {
                id: yield* safeId(),
                tokenHash: yield* hash(sessionToken),
                csrfTokenHash: yield* hash(csrfToken),
                expiresAt,
            };
            const result = {
                user: authUser(user),
                expiresAt,
                cookies: {
                    session: cookie(
                        config.sessionCookie,
                        sessionToken,
                        expiresAt,
                    ),
                    csrf: cookie(config.csrfCookie, csrfToken, expiresAt),
                } satisfies SessionCookieMaterial,
            };
            return { session, result };
        });

        const verifyTurnstile = (input: HumanCheck, expectedAction: string) => {
            if (config.turnstileSecretKey === null) return Effect.void;
            if (turnstile === undefined || input.turnstileToken === undefined) {
                return Effect.fail(
                    new TurnstileInputError({
                        field: 'token',
                        reason: 'invalid',
                    }),
                );
            }
            return turnstile.verify({
                token: input.turnstileToken,
                expectedAction,
                ...(input.remoteIp === undefined
                    ? {}
                    : { remoteIp: input.remoteIp }),
            });
        };

        /** Fails unless the challenge was issued for this deployment. */
        const requireExpected = <E>(
            context: {
                readonly expectedRpId: string;
                readonly expectedOrigin: string;
            },
            error: () => E,
        ) =>
            context.expectedRpId === config.rpId &&
            context.expectedOrigin === config.origin
                ? Effect.void
                : Effect.fail(error());

        const cleanupRetainedRecords = (at: number) =>
            repository.cleanupRetainedRecords({
                expiredSessionCutoff: at - EXPIRED_SESSION_RETENTION_MS,
                revokedSessionCutoff: at - REVOKED_SESSION_RETENTION_MS,
                challengeCutoff: at - WEBAUTHN_CHALLENGE_RETENTION_MS,
                accessLinkCutoff: at - ACCESS_LINK_RETENTION_MS,
                securityEventCutoff: at - SECURITY_EVENT_RETENTION_MS,
                batchSize: AUTH_CLEANUP_BATCH_SIZE,
            });

        const challengeFields = (at: number) => ({
            rpId: config.rpId,
            origin: config.origin,
            now: at,
            expiresAt: at + config.challengeTtlMs,
        });

        return {
            newSession,
            verifyTurnstile,
            requireExpected,
            cleanupRetainedRecords,
            challengeFields,
        };
    });

export type Ceremony = Effect.Success<ReturnType<typeof makeCeremony>>;
