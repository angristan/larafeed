import { isoCBOR } from '@simplewebauthn/server/helpers';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { makeWebAuthn } from './webauthn';

const webAuthn = makeWebAuthn();

const rpId = 'larafeed-test.stanislas.cloud';
const origin = `https://${rpId}`;
const userHandle = new Uint8Array(32).fill(7);
const credentialId = new Uint8Array(16).fill(9);

const base64Url = (bytes: Uint8Array): string =>
    btoa(String.fromCharCode(...bytes))
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/u, '');

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array> =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

const concat = (...parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
    const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        out.set(part, offset);
        offset += part.length;
    }
    return out;
};

// WebCrypto signs ECDSA as raw r || s; WebAuthn carries an ASN.1 DER sequence.
const derSignature = (raw: Uint8Array): Uint8Array => {
    const integer = (value: Uint8Array) => {
        let start = 0;
        while (start < value.length - 1 && value[start] === 0) start += 1;
        const trimmed = value.slice(start);
        const body =
            (trimmed[0] ?? 0) & 0x80
                ? concat(Uint8Array.of(0), trimmed)
                : trimmed;
        return concat(Uint8Array.of(0x02, body.length), body);
    };
    const sequence = concat(integer(raw.slice(0, 32)), integer(raw.slice(32)));
    return concat(Uint8Array.of(0x30, sequence.length), sequence);
};

const clientData = (type: string, challenge: string) =>
    new TextEncoder().encode(
        JSON.stringify({ type, challenge, origin, crossOrigin: false }),
    );

const challengeHash = (challenge: string) =>
    sha256(new TextEncoder().encode(challenge));

/** A software authenticator holding one P-256 passkey. */
const makeAuthenticator = async () => {
    const keys = (await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify'],
    )) as CryptoKeyPair;
    const jwk = (await crypto.subtle.exportKey('jwk', keys.publicKey)) as {
        x: string;
        y: string;
    };
    const fromBase64Url = (value: string) =>
        Uint8Array.from(
            atob(value.replaceAll('-', '+').replaceAll('_', '/')),
            (char) => char.charCodeAt(0),
        );
    const cosePublicKey = isoCBOR.encode(
        new Map<number, number | Uint8Array>([
            [1, 2],
            [3, -7],
            [-1, 1],
            [-2, fromBase64Url(jwk.x)],
            [-3, fromBase64Url(jwk.y)],
        ]),
    );
    const rpIdHash = await sha256(new TextEncoder().encode(rpId));
    const userPresentAndVerified = 0x01 | 0x04;
    const counter = (value: number) => Uint8Array.of(0, 0, 0, value);

    return {
        register: (challenge: string) => {
            const authenticatorData = concat(
                rpIdHash,
                Uint8Array.of(userPresentAndVerified | 0x40),
                counter(0),
                new Uint8Array(16),
                Uint8Array.of(0, credentialId.length),
                credentialId,
                cosePublicKey,
            );
            return {
                id: base64Url(credentialId),
                rawId: base64Url(credentialId),
                type: 'public-key',
                clientExtensionResults: {},
                response: {
                    clientDataJSON: base64Url(
                        clientData('webauthn.create', challenge),
                    ),
                    attestationObject: base64Url(
                        isoCBOR.encode(
                            new Map<string, unknown>([
                                ['fmt', 'none'],
                                ['attStmt', new Map()],
                                ['authData', authenticatorData],
                            ]) as Parameters<typeof isoCBOR.encode>[0],
                        ),
                    ),
                    transports: ['internal'],
                },
            };
        },
        signIn: async (challenge: string, signCount: number) => {
            const authenticatorData = concat(
                rpIdHash,
                Uint8Array.of(userPresentAndVerified),
                counter(signCount),
            );
            const clientDataJSON = clientData('webauthn.get', challenge);
            const signature = new Uint8Array(
                await crypto.subtle.sign(
                    { name: 'ECDSA', hash: 'SHA-256' },
                    keys.privateKey,
                    concat(authenticatorData, await sha256(clientDataJSON)),
                ),
            );
            return {
                id: base64Url(credentialId),
                rawId: base64Url(credentialId),
                type: 'public-key',
                clientExtensionResults: {},
                response: {
                    clientDataJSON: base64Url(clientDataJSON),
                    authenticatorData: base64Url(authenticatorData),
                    signature: base64Url(derSignature(signature)),
                    userHandle: base64Url(userHandle),
                },
            };
        },
    };
};

describe('WebAuthn Workerd compatibility', () => {
    it('generates discoverable environment-bound passkey options', async () => {
        const authentication = await Effect.runPromise(
            webAuthn.authenticationOptions({ rpId }),
        );
        const registration = await Effect.runPromise(
            webAuthn.registrationOptions({
                rpName: 'Larafeed Test',
                rpId,
                user: {
                    handle: userHandle,
                    username: 'owner',
                    displayName: 'Owner',
                },
                excludeCredentials: [],
            }),
        );

        expect(authentication.rpId).toBe(rpId);
        expect(authentication.userVerification).toBe('required');
        expect(authentication.allowCredentials ?? []).toEqual([]);
        expect(authentication.challenge).toMatch(/^[A-Za-z0-9_-]+$/u);
        expect(registration.rp).toMatchObject({ id: rpId });
        expect(registration.authenticatorSelection).toMatchObject({
            residentKey: 'required',
            userVerification: 'required',
        });
        expect(registration.challenge).toMatch(/^[A-Za-z0-9_-]+$/u);
    });

    it('registers a passkey and verifies its signed sign-in', async () => {
        const authenticator = await makeAuthenticator();

        const registrationChallenge = 'registration-challenge';
        const registered = await Effect.runPromise(
            webAuthn.verifyRegistration({
                response: authenticator.register(registrationChallenge),
                expectedChallengeHash: await challengeHash(
                    registrationChallenge,
                ),
                expectedOrigin: origin,
                expectedRpId: rpId,
            }),
        );
        expect(registered.credentialId).toEqual(credentialId);
        expect(registered.transports).toEqual(['internal']);

        const signInChallenge = 'sign-in-challenge';
        const signIn = await authenticator.signIn(signInChallenge, 1);
        const verify = async (response: Record<string, unknown>) =>
            Effect.runPromiseExit(
                webAuthn.verifyAuthentication({
                    response,
                    expectedChallengeHash: await challengeHash(signInChallenge),
                    expectedOrigin: origin,
                    expectedRpId: rpId,
                    expectedUserHandle: userHandle,
                    credential: {
                        credentialId: registered.credentialId,
                        publicKey: registered.publicKey,
                        signCount: registered.signCount,
                        transports: registered.transports,
                    },
                }),
            );

        const verified = await verify(signIn);
        expect(verified._tag).toBe('Success');
        if (verified._tag === 'Success') {
            expect(verified.value.newSignCount).toBe(1);
        }

        const otherKey = await (await makeAuthenticator()).signIn(
            signInChallenge,
            1,
        );
        const forged = await verify({
            ...signIn,
            response: {
                ...signIn.response,
                signature: otherKey.response.signature,
            },
        });
        expect(forged._tag).toBe('Failure');
    });
});
