import type { AppTokenScope, AuthUser } from '@shared/schemas/auth';
import { Clock, Context, Effect, Layer } from 'effect';

import { NotFound, ValidationError } from '../errors';
import {
    type AuthConfig,
    type AuthCookieConfig,
    parseAuthConfig,
} from './config';
import {
    generateRandomToken,
    generateSafeId,
    md5Hex,
    sha256Bytes,
    timingSafeEqual,
} from './crypto';
import {
    AccessLinkInvalid,
    AuthenticationFailed,
    CsrfInvalid,
    DevLoginUserNotFound,
    Forbidden,
    Unauthenticated,
} from './errors';
import { type AuthOperator, makeAuthOperator } from './operator';
import {
    AuthRepository,
    type NewSession,
    type NewUser,
    type RegistrationUser,
} from './repository';
import {
    makeTurnstileValidator,
    TurnstileInputError,
    type TurnstileValidator,
} from './turnstile';
import {
    makeWebAuthn,
    type VerifiedRegistration,
    type WebAuthn,
} from './webauthn';

export const SESSION_IDLE_TIMEOUT_MS = 7 * 24 * 60 * 60 * 1_000;
export const SESSION_LAST_SEEN_THROTTLE_MS = 15 * 60 * 1_000;
export const ACCESS_LINK_TTL_MS = 30 * 60 * 1_000;
export const APP_TOKEN_LAST_USED_THROTTLE_MS = 15 * 60 * 1_000;
export const AUTH_CLEANUP_BATCH_SIZE = 100;
export const EXPIRED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const REVOKED_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const WEBAUTHN_CHALLENGE_RETENTION_MS = 24 * 60 * 60 * 1_000;
export const ACCESS_LINK_RETENTION_MS = 30 * 24 * 60 * 60 * 1_000;
export const SECURITY_EVENT_RETENTION_MS = 365 * 24 * 60 * 60 * 1_000;

/**
 * The user the local development login creates when the database has no
 * users. Admin, like the first user the operator enrollment link creates.
 */
export const DEV_LOGIN_FIRST_USER = {
    username: 'dev',
    email: 'dev@localhost',
    displayName: 'Developer',
    isAdmin: true,
} as const;
/** Usernames the login page may suggest while the local login is enabled. */
export const DEV_LOGIN_USERNAME_LIMIT = 50;

export const TURNSTILE_ACTIONS = {
    authenticationOptions: 'authentication_options',
    authenticationVerify: 'authentication_verify',
    accessRegistrationOptions: 'registration_options',
    accessRegistrationVerify: 'registration_verify',
    passkeyRegistrationOptions: 'registration_options',
    passkeyRegistrationVerify: 'registration_verify',
} as const;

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

export interface AppTokenAuthenticationResult {
    readonly tokenId: number;
    readonly user: AuthUser;
    readonly scopes: readonly AppTokenScope[];
}

export interface MutationRequestMetadata {
    readonly method: string;
    readonly origin?: string;
    readonly contentType?: string;
    readonly csrfCookieToken?: string;
    readonly csrfHeaderToken?: string;
}

/** Turnstile and the remote address, for the ceremonies that check them. */
interface HumanCheck {
    readonly turnstileToken?: string;
    readonly remoteIp?: string;
}

export interface AuthOptions {
    readonly config: AuthConfig;
    readonly webAuthn: WebAuthn;
    /** Required when the config enables Turnstile. */
    readonly turnstile?: TurnstileValidator;
}

const authUser = (user: AuthUser): AuthUser => ({
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    isAdmin: user.isAdmin,
});

const challenge = (options: Record<string, unknown>) =>
    typeof options.challenge === 'string' && options.challenge.length > 0
        ? Effect.succeed(options.challenge)
        : Effect.fail(new ValidationError());

const cookie = (
    config: AuthCookieConfig,
    value: string,
    expiresAt: number,
): CookieValue => ({ ...config, value, expiresAt });

const passkeyResponse = (passkey: {
    readonly id: number;
    readonly name: string;
    readonly transports: readonly string[];
    readonly backedUp: boolean;
    readonly createdAt: number;
    readonly lastUsedAt: number | null;
}) => ({
    id: passkey.id,
    name: passkey.name,
    transports: [...passkey.transports],
    backedUp: passkey.backedUp,
    createdAt: passkey.createdAt,
    lastUsedAt: passkey.lastUsedAt,
});

const requireAdmin = (session: AuthenticatedSession) =>
    session.user.isAdmin ? Effect.void : Effect.fail(new Forbidden());

const validName = (value: string, maximum: number): boolean =>
    value.trim() === value && value.length > 0 && value.length <= maximum;

const verifiedPasskey = (
    id: number,
    name: string,
    verified: VerifiedRegistration,
) => ({
    id,
    name,
    credentialId: verified.credentialId,
    publicKey: verified.publicKey,
    signCount: verified.signCount,
    transports: verified.transports,
    aaguid: verified.aaguid,
    backedUp: verified.backedUp,
});

const token = () => generateRandomToken();
const safeId = () => generateSafeId();
const hash = (value: string | Uint8Array) => sha256Bytes(value);
const now = Clock.currentTimeMillis;

export const makeAuthService = ({ config, webAuthn, turnstile }: AuthOptions) =>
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

        /** Registration options and the hash of their challenge. */
        const registrationOptions = Effect.fn('auth.registration.options')(
            function* (context: RegistrationUser) {
                const options = yield* webAuthn.registrationOptions({
                    rpId: config.rpId,
                    rpName: config.rpName,
                    user: context.user,
                    excludeCredentials: context.passkeys,
                });
                const challengeHash = yield* hash(yield* challenge(options));
                return { options, challengeHash };
            },
        );

        const challengeFields = (at: number) => ({
            rpId: config.rpId,
            origin: config.origin,
            now: at,
            expiresAt: at + config.challengeTtlMs,
        });

        // Local development login. Routes only call it when the config
        // enables it; the check here keeps the service closed if a caller
        // forgets.
        const requireDevLogin = () =>
            config.devLoginEnabled ? Effect.void : Effect.fail(new NotFound());

        const authenticateTokenHash = Effect.fn(
            'auth.appToken.authenticateHash',
        )(function* (input: {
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
        });

        return {
            authenticationOptions: Effect.fn('auth.authentication.options')(
                function* (input: HumanCheck) {
                    yield* verifyTurnstile(
                        input,
                        TURNSTILE_ACTIONS.authenticationOptions,
                    );
                    const at = yield* now;
                    yield* cleanupRetainedRecords(at);
                    const options = yield* webAuthn.authenticationOptions({
                        rpId: config.rpId,
                    });
                    const challengeId = yield* safeId();
                    yield* repository.issueAuthenticationChallenge({
                        id: challengeId,
                        challengeHash: yield* hash(yield* challenge(options)),
                        ...challengeFields(at),
                    });
                    return { challengeId, options };
                },
            ),

            verifyAuthentication: Effect.fn('auth.authentication.verify')(
                function* (
                    input: HumanCheck & {
                        readonly challengeId: number;
                        readonly response: Record<string, unknown>;
                    },
                ) {
                    yield* verifyTurnstile(
                        input,
                        TURNSTILE_ACTIONS.authenticationVerify,
                    );
                    const credentialId = yield* webAuthn
                        .authenticationCredentialId(input.response)
                        .pipe(
                            Effect.mapError(() => new AuthenticationFailed()),
                        );
                    const at = yield* now;
                    const context =
                        yield* repository.consumeAuthenticationChallenge({
                            challengeId: input.challengeId,
                            credentialId,
                            now: at,
                        });
                    yield* requireExpected(
                        context,
                        () => new AuthenticationFailed(),
                    );
                    const verified = yield* webAuthn
                        .verifyAuthentication({
                            response: input.response,
                            expectedChallengeHash: context.challengeHash,
                            expectedOrigin: config.origin,
                            expectedRpId: config.rpId,
                            expectedUserHandle: context.user.handle,
                            credential: context.passkey,
                        })
                        .pipe(
                            Effect.mapError(() => new AuthenticationFailed()),
                        );
                    const { session, result } = yield* newSession(
                        context.user,
                        at,
                    );
                    yield* repository.completeAuthentication({
                        userId: context.user.id,
                        passkey: context.passkey,
                        newSignCount: verified.newSignCount,
                        backedUp: verified.backedUp,
                        session,
                        eventId: yield* safeId(),
                        now: at,
                    });
                    return result;
                },
            ),

            accessRegistrationOptions: Effect.fn(
                'auth.accessRegistration.options',
            )(function* (input: HumanCheck & { readonly accessToken: string }) {
                yield* verifyTurnstile(
                    input,
                    TURNSTILE_ACTIONS.accessRegistrationOptions,
                );
                const at = yield* now;
                yield* cleanupRetainedRecords(at);
                const context = yield* repository.findAccessContext({
                    tokenHash: yield* hash(input.accessToken),
                    now: at,
                });
                const { options, challengeHash } =
                    yield* registrationOptions(context);
                const challengeId = yield* safeId();
                yield* repository.issueAccessChallenge({
                    id: challengeId,
                    linkId: context.linkId,
                    challengeHash,
                    ...challengeFields(at),
                });
                return { challengeId, purpose: context.purpose, options };
            }),

            accessRegistrationVerify: Effect.fn(
                'auth.accessRegistration.verify',
            )(function* (
                input: HumanCheck & {
                    readonly accessToken: string;
                    readonly challengeId: number;
                    readonly name: string;
                    readonly response: Record<string, unknown>;
                },
            ) {
                if (!validName(input.name, 100)) {
                    return yield* new ValidationError();
                }
                yield* verifyTurnstile(
                    input,
                    TURNSTILE_ACTIONS.accessRegistrationVerify,
                );
                const owner = {
                    accessTokenHash: yield* hash(input.accessToken),
                };
                const at = yield* now;
                const context = yield* repository.consumeRegistrationChallenge({
                    challengeId: input.challengeId,
                    owner,
                    now: at,
                });
                yield* requireExpected(context, () => new AccessLinkInvalid());
                const verified = yield* webAuthn
                    .verifyRegistration({
                        response: input.response,
                        expectedChallengeHash: context.challengeHash,
                        expectedOrigin: config.origin,
                        expectedRpId: config.rpId,
                    })
                    .pipe(Effect.mapError(() => new AccessLinkInvalid()));
                const { session, result } = yield* newSession(context.user, at);
                yield* repository.completeRegistration({
                    accessLinkId: context.accessLinkId,
                    purpose: context.purpose,
                    userId: context.user.id,
                    owner,
                    passkey: verifiedPasskey(
                        yield* safeId(),
                        input.name,
                        verified,
                    ),
                    session,
                    eventId: yield* safeId(),
                    now: at,
                });
                return result;
            }),

            devLoginUsernames: Effect.fn('auth.devLogin.usernames')(
                function* () {
                    yield* requireDevLogin();
                    return yield* repository.listDevLoginUsernames(
                        DEV_LOGIN_USERNAME_LIMIT,
                    );
                },
            ),

            devLogin: Effect.fn('auth.devLogin')(function* (input: {
                readonly username: string;
            }) {
                yield* requireDevLogin();
                if (!validName(input.username, 100)) {
                    return yield* new ValidationError();
                }
                const at = yield* now;
                const existing = yield* repository.findDevLoginUser(
                    input.username,
                );
                let user: NewUser;
                if (existing !== undefined) {
                    user = existing;
                } else if (
                    input.username === DEV_LOGIN_FIRST_USER.username &&
                    (yield* repository.countUsers()) === 0
                ) {
                    user = {
                        ...DEV_LOGIN_FIRST_USER,
                        id: yield* safeId(),
                        handle: yield* token().pipe(Effect.flatMap(hash)),
                    };
                } else {
                    return yield* new DevLoginUserNotFound();
                }
                const { session, result } = yield* newSession(user, at);
                yield* repository.completeDevLogin({
                    user,
                    createUser: existing === undefined,
                    session,
                    eventId: yield* safeId(),
                    now: at,
                });
                return result;
            }),

            passkeyRegistrationOptions: Effect.fn(
                'auth.passkeyRegistration.options',
            )(function* (session: AuthenticatedSession, input: HumanCheck) {
                yield* verifyTurnstile(
                    input,
                    TURNSTILE_ACTIONS.passkeyRegistrationOptions,
                );
                const at = yield* now;
                yield* cleanupRetainedRecords(at);
                const context = yield* repository.findUserRegistrationContext(
                    session.user.id,
                );
                const { options, challengeHash } =
                    yield* registrationOptions(context);
                const challengeId = yield* safeId();
                yield* repository.issueAuthenticatedRegistrationChallenge({
                    linkId: yield* safeId(),
                    linkTokenHash: yield* token().pipe(Effect.flatMap(hash)),
                    challengeId,
                    userId: session.user.id,
                    challengeHash,
                    ...challengeFields(at),
                });
                return { challengeId, purpose: 'enrollment' as const, options };
            }),

            passkeyRegistrationVerify: Effect.fn(
                'auth.passkeyRegistration.verify',
            )(function* (
                session: AuthenticatedSession,
                input: HumanCheck & {
                    readonly challengeId: number;
                    readonly name: string;
                    readonly response: Record<string, unknown>;
                },
            ) {
                if (!validName(input.name, 100)) {
                    return yield* new ValidationError();
                }
                yield* verifyTurnstile(
                    input,
                    TURNSTILE_ACTIONS.passkeyRegistrationVerify,
                );
                const owner = { authenticatedUserId: session.user.id };
                const at = yield* now;
                const context = yield* repository.consumeRegistrationChallenge({
                    challengeId: input.challengeId,
                    owner,
                    now: at,
                });
                yield* requireExpected(
                    context,
                    () => new AuthenticationFailed(),
                );
                if (context.user.id !== session.user.id) {
                    return yield* new AuthenticationFailed();
                }
                const verified = yield* webAuthn
                    .verifyRegistration({
                        response: input.response,
                        expectedChallengeHash: context.challengeHash,
                        expectedOrigin: config.origin,
                        expectedRpId: config.rpId,
                    })
                    .pipe(Effect.mapError(() => new AuthenticationFailed()));
                const passkey = verifiedPasskey(
                    yield* safeId(),
                    input.name,
                    verified,
                );
                yield* repository.completeRegistration({
                    accessLinkId: context.accessLinkId,
                    purpose: context.purpose,
                    userId: session.user.id,
                    owner,
                    passkey,
                    eventId: yield* safeId(),
                    now: at,
                });
                return {
                    passkey: passkeyResponse({
                        ...passkey,
                        lastUsedAt: null,
                        createdAt: at,
                    }),
                };
            }),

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

            listPasskeys: (session: AuthenticatedSession) =>
                repository.listPasskeys(session.user.id).pipe(
                    Effect.map((passkeys) => ({
                        passkeys: passkeys.map(passkeyResponse),
                    })),
                ),

            deletePasskey: Effect.fn('auth.passkey.delete')(function* (
                session: AuthenticatedSession,
                passkeyId: number,
            ) {
                yield* repository.deletePasskey({
                    userId: session.user.id,
                    passkeyId,
                    eventId: yield* safeId(),
                    now: yield* now,
                });
            }),

            createEnrollmentLink: Effect.fn('auth.access.createEnrollment')(
                function* (
                    session: AuthenticatedSession,
                    input: {
                        readonly username: string;
                        readonly email: string;
                        readonly displayName: string;
                        readonly isAdmin: boolean;
                    },
                ) {
                    yield* requireAdmin(session);
                    if (
                        !validName(input.username, 100) ||
                        !validName(input.email, 320) ||
                        !validName(input.displayName, 200)
                    ) {
                        return yield* new ValidationError();
                    }
                    const at = yield* now;
                    const plaintextToken = yield* token();
                    const userId = yield* safeId();
                    const linkId = yield* safeId();
                    const expiresAt = at + ACCESS_LINK_TTL_MS;
                    yield* repository.createEnrollmentLink({
                        actorUserId: session.user.id,
                        user: {
                            ...input,
                            id: userId,
                            handle: yield* hash(yield* token()),
                        },
                        linkId,
                        tokenHash: yield* hash(plaintextToken),
                        eventId: yield* safeId(),
                        now: at,
                        expiresAt,
                    });
                    return {
                        id: linkId,
                        userId,
                        purpose: 'enrollment' as const,
                        url: `${config.origin}/auth/enroll#token=${encodeURIComponent(plaintextToken)}`,
                        expiresAt,
                    };
                },
            ),

            createRecoveryLink: Effect.fn('auth.access.createRecovery')(
                function* (
                    session: AuthenticatedSession,
                    targetUserId: number,
                ) {
                    yield* requireAdmin(session);
                    const at = yield* now;
                    const plaintextToken = yield* token();
                    const linkId = yield* safeId();
                    const expiresAt = at + ACCESS_LINK_TTL_MS;
                    yield* repository.createRecoveryLink({
                        actorUserId: session.user.id,
                        targetUserId,
                        linkId,
                        tokenHash: yield* hash(plaintextToken),
                        eventId: yield* safeId(),
                        now: at,
                        expiresAt,
                    });
                    return {
                        id: linkId,
                        userId: targetUserId,
                        purpose: 'recovery' as const,
                        url: `${config.origin}/auth/recover#token=${encodeURIComponent(plaintextToken)}`,
                        expiresAt,
                    };
                },
            ),

            revokeAccessLink: Effect.fn('auth.access.revoke')(function* (
                session: AuthenticatedSession,
                linkId: number,
            ) {
                yield* requireAdmin(session);
                yield* repository.revokeAccessLink({
                    actorUserId: session.user.id,
                    linkId,
                    eventId: yield* safeId(),
                    now: yield* now,
                });
            }),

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
                        (scope) =>
                            scope === 'google-reader' || scope === 'fever',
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

            authenticateFeverApiKey: Effect.fn(
                'auth.appToken.authenticateFever',
            )(function* (apiKey: string) {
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
            }),
        };
    });

export type AuthService = Effect.Success<ReturnType<typeof makeAuthService>>;

/** What every authenticated route needs: the config and the service. */
export interface AuthRuntime {
    readonly config: AuthConfig;
    readonly service: AuthService;
    readonly operator?: AuthOperator;
}

/** Builds auth for `env`. It needs the Database. */
export const makeAuthRuntime = (env: Env) =>
    Effect.gen(function* () {
        const config = yield* parseAuthConfig(env);
        const turnstile =
            config.turnstileSecretKey === null
                ? undefined
                : makeTurnstileValidator({
                      secretKey: config.turnstileSecretKey,
                      expectedHostname: config.rpId,
                  });
        return {
            config,
            service: yield* makeAuthService({
                config,
                webAuthn: makeWebAuthn(),
                ...(turnstile === undefined ? {} : { turnstile }),
            }),
            operator: yield* makeAuthOperator(config, env.AUTH_OPERATOR_SECRET),
        } satisfies AuthRuntime;
    }).pipe(Effect.provide(AuthRepository.layer));

export class Auth extends Context.Service<Auth, AuthRuntime>()(
    'larafeed/Auth',
) {
    /** Auth for `env`; it still needs the Database. */
    static readonly layer = (env: Env) =>
        Layer.effect(Auth, makeAuthRuntime(env));
}
