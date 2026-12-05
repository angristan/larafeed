/**
 * Signed-in sessions: the request's session from its cookie, the CSRF
 * check on mutations, and sign-out.
 */
import type { AuthUser } from '@shared/schemas/auth';
import { Effect } from 'effect';

import type { AuthConfig, AuthCookieConfig } from './config';
import { timingSafeEqual } from './crypto';
import { CsrfInvalid, Unauthenticated } from './errors';
import { AuthRepository } from './repository';
import { hash, now, safeId } from './shared';

export const SESSION_IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1_000;
export const SESSION_LAST_SEEN_THROTTLE_MS = 15 * 60 * 1_000;

export interface CookieValue extends AuthCookieConfig {
    readonly value: string;
    readonly expiresAt: number;
}

export interface SessionCookieMaterial {
    readonly session: CookieValue;
    readonly csrf: CookieValue;
}

export interface AuthenticatedSession {
    readonly sessionId: number;
    readonly user: AuthUser;
    readonly expiresAt: number;
    /** Server-owned session issue time. Missing values must fail freshness checks. */
    readonly createdAt?: number;
    /** Internal verifier material. HTTP adapters must not serialize this field. */
    readonly csrfTokenHash: Uint8Array;
}

export interface MutationRequestMetadata {
    readonly method: string;
    readonly origin?: string;
    readonly contentType?: string;
    readonly csrfCookieToken?: string;
    readonly csrfHeaderToken?: string;
}

export const authUser = (user: AuthUser): AuthUser => ({
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
});

export const cookie = (
    config: AuthCookieConfig,
    value: string,
    expiresAt: number,
): CookieValue => ({ ...config, value, expiresAt });

export const makeSessions = (config: AuthConfig) =>
    Effect.gen(function* () {
        const repository = yield* AuthRepository;

        return {
            authenticateSession: Effect.fn('auth.session.authenticate')(
                function* (sessionToken: string | undefined) {
                    if (
                        sessionToken === undefined ||
                        sessionToken.length === 0
                    ) {
                        return yield* new Unauthenticated();
                    }
                    const at = yield* now;
                    const session = yield* repository.findSession({
                        tokenHash: yield* hash(sessionToken),
                        now: at,
                        idleCutoff: at - SESSION_IDLE_TIMEOUT_MS,
                        lastSeenThrottleCutoff:
                            at - SESSION_LAST_SEEN_THROTTLE_MS,
                    });
                    const authenticated: AuthenticatedSession = {
                        sessionId: session.id,
                        user: authUser(session.user),
                        expiresAt: session.expiresAt,
                        createdAt: session.createdAt,
                        csrfTokenHash: session.csrfTokenHash,
                    };
                    return authenticated;
                },
            ),

            authorizeMutation: Effect.fn('auth.csrf.authorize')(function* (
                session: AuthenticatedSession,
                metadata: MutationRequestMetadata,
            ) {
                const method = metadata.method.toUpperCase();
                if (
                    method === 'GET' ||
                    method === 'HEAD' ||
                    method === 'OPTIONS'
                ) {
                    return;
                }
                const mediaType = metadata.contentType
                    ?.split(';', 1)[0]
                    ?.trim()
                    .toLowerCase();
                const cookieToken = metadata.csrfCookieToken ?? '';
                const headerToken = metadata.csrfHeaderToken ?? '';
                if (
                    metadata.origin !== config.origin ||
                    mediaType !== 'application/json' ||
                    cookieToken.length === 0 ||
                    cookieToken.length > 2048 ||
                    headerToken.length === 0 ||
                    headerToken.length > 2048 ||
                    !timingSafeEqual(
                        new TextEncoder().encode(cookieToken),
                        new TextEncoder().encode(headerToken),
                    )
                ) {
                    return yield* new CsrfInvalid();
                }
                const suppliedHash = yield* hash(headerToken);
                if (!timingSafeEqual(suppliedHash, session.csrfTokenHash)) {
                    return yield* new CsrfInvalid();
                }
            }),

            revokeSession: Effect.fn('auth.session.revoke')(function* (
                sessionToken: string | undefined,
            ) {
                if (sessionToken !== undefined && sessionToken.length > 0) {
                    yield* repository.revokeSession({
                        tokenHash: yield* hash(sessionToken),
                        eventId: yield* safeId(),
                        now: yield* now,
                    });
                }
                return {
                    session: cookie(config.sessionCookie, '', 0),
                    csrf: cookie(config.csrfCookie, '', 0),
                } satisfies SessionCookieMaterial;
            }),
        };
    });
