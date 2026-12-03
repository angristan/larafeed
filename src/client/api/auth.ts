import {
    type AccessRegistrationOptionsRequest,
    type AccessRegistrationVerifyRequest,
    AuthConfigResponse,
    AuthenticatedSessionResponse,
    type AuthenticationOptionsRequest,
    AuthenticationOptionsResponse,
    type AuthenticationVerifyRequest,
    AuthSessionResponse,
    type DevLoginRequest,
    PasskeyListResponse,
    type PasskeyRegistrationVerifyRequest,
    PasskeyResponse,
    RegistrationOptionsResponse,
} from '@shared/http';
import { Effect, type Schema } from 'effect';

import { AuthClientError } from './authError';
import {
    type ApiClientError,
    type ClientErrorClass,
    jsonClient,
} from './jsonClient';

export { AuthClientError } from './authError';

export type AuthConfig = typeof AuthConfigResponse.Type;
export type AuthSession = typeof AuthSessionResponse.Type;
export type AuthenticatedSession = typeof AuthenticatedSessionResponse.Type;
export type AuthenticationOptions = typeof AuthenticationOptionsResponse.Type;
export type RegistrationOptions = typeof RegistrationOptionsResponse.Type;
export type PasskeyList = typeof PasskeyListResponse.Type;
export type PasskeyRecord = PasskeyList['passkeys'][number];

const { requestJson, requestNoContent } = jsonClient(
    'authentication',
    AuthClientError,
);

const postJson = <A>(
    path: string,
    schema: Schema.Decoder<A, never>,
    body: unknown,
) => requestJson(path, schema, { method: 'POST', body });

export const getAuthConfig = Effect.fn('AuthClient.getConfig')(() =>
    requestJson('/api/auth/config', AuthConfigResponse),
);

export const getAuthConfigPromise = (signal: AbortSignal) =>
    Effect.runPromise(getAuthConfig(), { signal });

export const getAuthSession = Effect.fn('AuthClient.getSession')(() =>
    requestJson('/api/auth/session', AuthSessionResponse),
);

export const getAuthenticationOptions = Effect.fn(
    'AuthClient.getAuthenticationOptions',
)((body: typeof AuthenticationOptionsRequest.Type) =>
    postJson(
        '/api/auth/authentication/options',
        AuthenticationOptionsResponse,
        body,
    ),
);

export const verifyAuthentication = Effect.fn(
    'AuthClient.verifyAuthentication',
)((body: typeof AuthenticationVerifyRequest.Type) =>
    postJson(
        '/api/auth/authentication/verify',
        AuthenticatedSessionResponse,
        body,
    ),
);

/** Local development only. The Worker answers 404 when it is disabled. */
export const devLogin = Effect.fn('AuthClient.devLogin')(
    (body: typeof DevLoginRequest.Type) =>
        postJson('/api/auth/dev-login', AuthenticatedSessionResponse, body),
);

export const getAccessRegistrationOptions = Effect.fn(
    'AuthClient.getAccessRegistrationOptions',
)((body: typeof AccessRegistrationOptionsRequest.Type) =>
    postJson(
        '/api/auth/access/registration/options',
        RegistrationOptionsResponse,
        body,
    ),
);

export const verifyAccessRegistration = Effect.fn(
    'AuthClient.verifyAccessRegistration',
)((body: typeof AccessRegistrationVerifyRequest.Type) =>
    postJson(
        '/api/auth/access/registration/verify',
        AuthenticatedSessionResponse,
        body,
    ),
);

export const listPasskeys = Effect.fn('AuthClient.listPasskeys')(() =>
    requestJson('/api/auth/passkeys', PasskeyListResponse),
);

export const getPasskeyRegistrationOptions = Effect.fn(
    'AuthClient.getPasskeyRegistrationOptions',
)((input: { readonly turnstileToken?: string; readonly csrfToken: string }) =>
    requestJson(
        '/api/auth/passkeys/registration/options',
        RegistrationOptionsResponse,
        {
            method: 'POST',
            body:
                input.turnstileToken === undefined
                    ? {}
                    : { turnstileToken: input.turnstileToken },
            csrfToken: input.csrfToken,
        },
    ),
);

export const verifyPasskeyRegistration = Effect.fn(
    'AuthClient.verifyPasskeyRegistration',
)(
    (
        input: typeof PasskeyRegistrationVerifyRequest.Type & {
            readonly csrfToken: string;
        },
    ) =>
        requestJson('/api/auth/passkeys/registration/verify', PasskeyResponse, {
            method: 'POST',
            body: {
                challengeId: input.challengeId,
                name: input.name,
                ...(input.turnstileToken === undefined
                    ? {}
                    : { turnstileToken: input.turnstileToken }),
                response: input.response,
            },
            csrfToken: input.csrfToken,
        }),
);

export const deletePasskey = Effect.fn('AuthClient.deletePasskey')(
    (input: { readonly passkeyId: number; readonly csrfToken: string }) =>
        requestNoContent(`/api/auth/passkeys/${input.passkeyId}`, {
            method: 'DELETE',
            csrfToken: input.csrfToken,
        }),
);

export const logout = Effect.fn('AuthClient.logout')((csrfToken: string) =>
    requestNoContent('/api/auth/logout', {
        method: 'POST',
        body: {},
        csrfToken,
    }),
);

export function readCsrfToken(cookie = document.cookie): string | undefined {
    for (const part of cookie.split(';')) {
        const separator = part.indexOf('=');
        if (separator === -1) {
            continue;
        }

        const name = part.slice(0, separator).trim();
        if (!/^(?:__Host-)?larafeed(?:-[a-z]+)?-csrf$/.test(name)) {
            continue;
        }

        const value = part.slice(separator + 1);
        if (value.length > 0) {
            try {
                return decodeURIComponent(value);
            } catch {
                return undefined;
            }
        }
    }

    return undefined;
}

/** The CSRF token, or the area's error asking the user to sign in again. */
export function requireCsrfToken<E extends ApiClientError>(
    ClientError: ClientErrorClass<E>,
): string {
    const csrfToken = readCsrfToken();
    if (csrfToken === undefined) {
        throw new ClientError(
            'status',
            'Your session security token is missing. Sign in again.',
            401,
            'unauthenticated',
        );
    }
    return csrfToken;
}
