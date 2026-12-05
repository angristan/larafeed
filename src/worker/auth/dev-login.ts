/** The passkey-free login for local development. */
import { Effect } from 'effect';

import { NotFound, ValidationError } from '../errors';
import type { Ceremony } from './ceremony';
import type { AuthConfig } from './config';
import { DevLoginUserNotFound } from './errors';
import { AuthRepository, type NewUser } from './repository';
import { hash, now, safeId, token, validName } from './shared';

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

export const makeDevLogin = (config: AuthConfig, { newSession }: Ceremony) =>
    Effect.gen(function* () {
        const repository = yield* AuthRepository;

        // Local development login. Routes only call it when the config
        // enables it; the check here keeps the service closed if a caller
        // forgets.
        const requireDevLogin = () =>
            config.devLoginEnabled ? Effect.void : Effect.fail(new NotFound());

        return {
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
        };
    });
