import { Context, Effect, Layer } from 'effect';

import { makeAccessLinkQueries } from './access-link-queries';
import { makeAppTokenQueries } from './app-token-queries';
import { makeAuthenticationQueries } from './authentication-queries';
import { makeCleanupQueries } from './cleanup-queries';
import { makeDevLoginQueries } from './dev-login-queries';
import { makePasskeyQueries } from './passkey-queries';
import { makeRegistrationQueries } from './registration-queries';
import { makeSessionQueries } from './session-queries';

export type { NewPasskey } from './registration-queries';
export type { NewSession, NewUser } from './sql';

const make = Effect.gen(function* () {
    return {
        ...(yield* makeCleanupQueries),
        ...(yield* makeAuthenticationQueries),
        ...(yield* makeRegistrationQueries),
        ...(yield* makeSessionQueries),
        ...(yield* makePasskeyQueries),
        ...(yield* makeAccessLinkQueries),
        ...(yield* makeAppTokenQueries),
        ...(yield* makeDevLoginQueries),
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
