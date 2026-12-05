/**
 * Passkey registration, through an access link or for a signed-in user,
 * and a signed-in user's passkey list.
 */
import { Effect } from 'effect';

import { ValidationError } from '../errors';
import {
    type AuthOptions,
    type Ceremony,
    challenge,
    type HumanCheck,
    TURNSTILE_ACTIONS,
} from './ceremony';
import { AccessLinkInvalid, AuthenticationFailed } from './errors';
import { AuthRepository, type RegistrationUser } from './repository';
import type { AuthenticatedSession } from './session';
import { hash, now, safeId, token, validName } from './shared';
import type { VerifiedRegistration } from './webauthn';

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

export const makePasskeys = (
    { config, webAuthn }: AuthOptions,
    {
        newSession,
        verifyTurnstile,
        requireExpected,
        cleanupRetainedRecords,
        challengeFields,
    }: Ceremony,
) =>
    Effect.gen(function* () {
        const repository = yield* AuthRepository;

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

        return {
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
        };
    });
