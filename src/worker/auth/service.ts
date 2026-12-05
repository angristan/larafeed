import { Context, Effect, Layer } from 'effect';

import { makeAccessLinks } from './access-links';
import { makeAppTokens } from './app-tokens';
import { makeAuthentication } from './authentication';
import { type AuthOptions, makeCeremony } from './ceremony';
import { type AuthConfig, parseAuthConfig } from './config';
import { makeDevLogin } from './dev-login';
import { type AuthOperator, makeAuthOperator } from './operator';
import { makePasskeys } from './passkeys';
import { AuthRepository } from './repository';
import { makeSessions } from './session';
import { makeTurnstileValidator } from './turnstile';
import { makeWebAuthn } from './webauthn';

export { ACCESS_LINK_TTL_MS } from './access-links';
export {
    APP_TOKEN_LAST_USED_THROTTLE_MS,
    type AppTokenAuthenticationResult,
} from './app-tokens';
export {
    ACCESS_LINK_RETENTION_MS,
    AUTH_CLEANUP_BATCH_SIZE,
    type AuthOptions,
    EXPIRED_SESSION_RETENTION_MS,
    REVOKED_SESSION_RETENTION_MS,
    SECURITY_EVENT_RETENTION_MS,
    TURNSTILE_ACTIONS,
    WEBAUTHN_CHALLENGE_RETENTION_MS,
} from './ceremony';
export { DEV_LOGIN_FIRST_USER, DEV_LOGIN_USERNAME_LIMIT } from './dev-login';
export {
    type AuthenticatedSession,
    type CookieValue,
    type MutationRequestMetadata,
    SESSION_IDLE_TIMEOUT_MS,
    SESSION_LAST_SEEN_THROTTLE_MS,
    type SessionCookieMaterial,
} from './session';

export const makeAuthService = (options: AuthOptions) =>
    Effect.gen(function* () {
        const ceremony = yield* makeCeremony(options);
        return {
            ...(yield* makeAuthentication(options, ceremony)),
            ...(yield* makePasskeys(options, ceremony)),
            ...(yield* makeDevLogin(options.config, ceremony)),
            ...(yield* makeSessions(options.config)),
            ...(yield* makeAccessLinks(options.config)),
            ...(yield* makeAppTokens),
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
const makeAuthRuntime = (env: Env) =>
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
