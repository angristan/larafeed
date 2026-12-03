import type { AccessLinkPurpose } from '@shared/schemas/auth';
import { Effect } from 'effect';

import {
    getAccessRegistrationOptions,
    getAuthenticationOptions,
    getPasskeyRegistrationOptions,
    verifyAccessRegistration,
    verifyAuthentication,
    verifyPasskeyRegistration,
} from '../api/auth';
import {
    executeTurnstile,
    type TurnstileHandle,
} from '../components/Turnstile';
import {
    AUTH_TURNSTILE_ACTIONS,
    requestAuthentication,
    requestRegistration,
} from './ceremony';

// Each flow asks the server for WebAuthn options, runs the browser ceremony,
// then sends the result back. Both server steps need their own Turnstile token.

export class RegistrationPurposeError extends Error {
    constructor() {
        super('This access link does not match this page.');
        this.name = 'RegistrationPurposeError';
    }
}

/** Signs in with a passkey and returns the new session. */
export async function signInWithPasskey(
    turnstile: TurnstileHandle | null,
    siteKey: string | null,
) {
    const optionsToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.authenticationOptions,
    );
    const ceremony = await Effect.runPromise(
        getAuthenticationOptions({ turnstileToken: optionsToken }),
    );
    const response = await requestAuthentication(ceremony.options);
    const verifyToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.authenticationVerify,
    );

    return Effect.runPromise(
        verifyAuthentication({
            challengeId: ceremony.challengeId,
            turnstileToken: verifyToken,
            response,
        }),
    );
}

/** Registers another passkey for the signed-in user. */
export async function addPasskey(
    turnstile: TurnstileHandle | null,
    siteKey: string | null,
    input: { readonly name: string; readonly csrfToken: string },
) {
    const optionsToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.registrationOptions,
    );
    const ceremony = await Effect.runPromise(
        getPasskeyRegistrationOptions({
            turnstileToken: optionsToken,
            csrfToken: input.csrfToken,
        }),
    );
    const response = await requestRegistration(ceremony.options);
    const verifyToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.registrationVerify,
    );

    return Effect.runPromise(
        verifyPasskeyRegistration({
            challengeId: ceremony.challengeId,
            name: input.name,
            response,
            turnstileToken: verifyToken,
            csrfToken: input.csrfToken,
        }),
    );
}

/**
 * Creates the first passkey for an enrollment or recovery access link and
 * returns the new session.
 */
export async function registerWithAccessLink(
    turnstile: TurnstileHandle | null,
    siteKey: string | null,
    input: {
        readonly accessToken: string;
        readonly purpose: AccessLinkPurpose;
        readonly name: string;
    },
) {
    const optionsToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.registrationOptions,
    );
    const ceremony = await Effect.runPromise(
        getAccessRegistrationOptions({
            accessToken: input.accessToken,
            turnstileToken: optionsToken,
        }),
    );

    if (ceremony.purpose !== input.purpose) {
        throw new RegistrationPurposeError();
    }

    const response = await requestRegistration(ceremony.options);
    const verifyToken = await executeTurnstile(
        turnstile,
        siteKey,
        AUTH_TURNSTILE_ACTIONS.registrationVerify,
    );

    return Effect.runPromise(
        verifyAccessRegistration({
            accessToken: input.accessToken,
            challengeId: ceremony.challengeId,
            name: input.name,
            turnstileToken: verifyToken,
            response,
        }),
    );
}
