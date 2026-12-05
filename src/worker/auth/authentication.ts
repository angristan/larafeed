/** Passkey sign-in: the authentication options, then their verification. */
import { Effect } from 'effect';

import {
    type AuthOptions,
    type Ceremony,
    challenge,
    type HumanCheck,
    TURNSTILE_ACTIONS,
} from './ceremony';
import { AuthenticationFailed } from './errors';
import { AuthRepository } from './repository';
import { hash, now, safeId } from './shared';

export const makeAuthentication = (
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
        };
    });
