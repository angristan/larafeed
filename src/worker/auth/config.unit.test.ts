import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import {
    type AuthConfigBindings,
    AuthConfigError,
    parseAuthConfig,
} from './config';

const PRODUCTION_RP_ID = 'larafeed.stanislas.cloud';
const PRODUCTION_ORIGIN = `https://${PRODUCTION_RP_ID}`;

const productionBindings = (
    overrides: Partial<AuthConfigBindings> = {},
): AuthConfigBindings => ({
    AUTH_ENVIRONMENT: 'production',
    AUTH_ORIGIN: PRODUCTION_ORIGIN,
    AUTH_RP_NAME: 'Larafeed',
    AUTH_CHALLENGE_TTL_SECONDS: '300',
    AUTH_SESSION_TTL_SECONDS: '2592000',
    TURNSTILE_ENABLED: 'true',
    TURNSTILE_SITE_KEY: 'site-key',
    TURNSTILE_SECRET_KEY: 'secret-key',
    ...overrides,
});

const parseFailure = (bindings: AuthConfigBindings) =>
    Effect.runPromise(Effect.flip(parseAuthConfig(bindings)));

describe('authentication configuration', () => {
    it('parses the exact production identity and hardened cookie policy', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(productionBindings()),
        );

        expect(config).toEqual({
            environment: 'production',
            rpId: PRODUCTION_RP_ID,
            origin: PRODUCTION_ORIGIN,
            rpName: 'Larafeed',
            challengeTtlMs: 300_000,
            sessionTtlMs: 2_592_000_000,
            turnstileSiteKey: 'site-key',
            turnstileSecretKey: 'secret-key',
            devLoginEnabled: false,
            sessionCookie: {
                name: '__Host-larafeed-session',
                httpOnly: true,
                secure: true,
                sameSite: 'Lax',
                path: '/',
            },
            csrfCookie: {
                name: '__Host-larafeed-csrf',
                httpOnly: false,
                secure: true,
                sameSite: 'Lax',
                path: '/',
            },
        });
    });

    it('disables Turnstile by default without requiring keys', async () => {
        const {
            TURNSTILE_ENABLED: _enabled,
            TURNSTILE_SITE_KEY: _siteKey,
            TURNSTILE_SECRET_KEY: _secretKey,
            ...bindings
        } = productionBindings();
        const config = await Effect.runPromise(parseAuthConfig(bindings));

        expect(config.turnstileSiteKey).toBeNull();
        expect(config.turnstileSecretKey).toBeNull();
    });

    it('fails closed when enabled without a site key', async () => {
        const { TURNSTILE_SITE_KEY: _siteKey, ...bindings } =
            productionBindings();
        const error = await parseFailure(bindings);

        expect(error).toMatchObject({
            field: 'TURNSTILE_SITE_KEY',
            reason: 'invalid',
        });
    });

    it('fails closed when enabled without a secret key', async () => {
        const { TURNSTILE_SECRET_KEY: _secretKey, ...bindings } =
            productionBindings();
        const error = await parseFailure(bindings);

        expect(error).toMatchObject({
            field: 'TURNSTILE_SECRET_KEY',
            reason: 'invalid',
        });
    });

    it('derives the RP ID from an installer-defined exact origin', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(
                productionBindings({
                    AUTH_ORIGIN: 'https://reader.example.com',
                }),
            ),
        );

        expect(config).toMatchObject({
            environment: 'production',
            rpId: 'reader.example.com',
            origin: 'https://reader.example.com',
        });
    });

    it('isolates secure preview cookies by environment', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(
                productionBindings({
                    AUTH_ENVIRONMENT: 'preview',
                    AUTH_ORIGIN: 'https://preview.larafeed.example',
                }),
            ),
        );

        expect(config.sessionCookie).toMatchObject({
            name: '__Host-larafeed-preview-session',
            secure: true,
        });
        expect(config.csrfCookie.name).toBe('__Host-larafeed-preview-csrf');
    });

    it('allows insecure cookies only for local development origins', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(
                productionBindings({
                    AUTH_ENVIRONMENT: 'development',
                    AUTH_ORIGIN: 'http://localhost:8787',
                }),
            ),
        );

        expect(config.origin).toBe('http://localhost:8787');
        expect(config.rpId).toBe('localhost');
        expect(config.sessionCookie).toMatchObject({
            name: 'larafeed-development-session',
            secure: false,
        });
    });

    it.each([
        [
            'a path-bearing origin',
            { AUTH_ORIGIN: `${PRODUCTION_ORIGIN}/auth` },
            'not_canonical',
        ],
        [
            'a trailing slash',
            { AUTH_ORIGIN: `${PRODUCTION_ORIGIN}/` },
            'not_canonical',
        ],
        [
            'an insecure preview',
            {
                AUTH_ENVIRONMENT: 'preview',
                AUTH_ORIGIN: 'http://preview.local',
            },
            'insecure_origin',
        ],
    ] satisfies ReadonlyArray<
        readonly [string, Partial<AuthConfigBindings>, string]
    >)(
        'rejects %s without deriving trust from the request Host',
        async (_, overrides, reason) => {
            const error = await parseFailure(productionBindings(overrides));

            expect(error).toBeInstanceOf(Error);
            expect(error).toBeInstanceOf(AuthConfigError);
            expect(error).toMatchObject({
                _tag: 'AuthConfigError',
                field: 'AUTH_ORIGIN',
                reason,
            });
        },
    );

    it.each([
        ['29', '2592000'],
        ['601', '2592000'],
        ['300.5', '2592000'],
        ['300', '299'],
        ['300', '31536001'],
    ])(
        'rejects unsafe challenge/session TTLs (%s, %s)',
        async (challengeTtl, sessionTtl) => {
            const error = await parseFailure(
                productionBindings({
                    AUTH_CHALLENGE_TTL_SECONDS: challengeTtl,
                    AUTH_SESSION_TTL_SECONDS: sessionTtl,
                }),
            );

            expect(error).toBeInstanceOf(AuthConfigError);
            expect(error).toMatchObject({
                field: 'bindings',
                reason: 'invalid',
            });
        },
    );

    it('does not normalize whitespace or expose rejected secret values', async () => {
        const rejectedSecret = ' secret-that-must-not-leak ';
        const error = await parseFailure(
            productionBindings({ TURNSTILE_SECRET_KEY: rejectedSecret }),
        );

        expect(error).toMatchObject({
            field: 'TURNSTILE_SECRET_KEY',
            reason: 'invalid',
        });
        expect(error.message).not.toContain(rejectedSecret);
        expect(JSON.stringify(error)).not.toContain(rejectedSecret);
    });
});

describe('local development login configuration', () => {
    const developmentBindings = (
        overrides: Partial<AuthConfigBindings> = {},
    ): AuthConfigBindings =>
        productionBindings({
            AUTH_ENVIRONMENT: 'development',
            AUTH_ORIGIN: 'http://localhost:5173',
            TURNSTILE_ENABLED: 'false',
            AUTH_DEV_LOGIN_ENABLED: 'true',
            ...overrides,
        });

    it.each([
        'http://localhost:5173',
        'http://127.0.0.1:8787',
        'http://[::1]:5180',
        'https://localhost:8443',
    ])('enables the login for development on %s', async (origin) => {
        const config = await Effect.runPromise(
            parseAuthConfig(developmentBindings({ AUTH_ORIGIN: origin })),
        );

        expect(config.devLoginEnabled).toBe(true);
    });

    it('is disabled when the flag is absent, even in local development', async () => {
        const { AUTH_DEV_LOGIN_ENABLED: _flag, ...bindings } =
            developmentBindings();
        const config = await Effect.runPromise(parseAuthConfig(bindings));

        expect(config.devLoginEnabled).toBe(false);
    });

    it('is disabled when the flag is "false"', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(
                developmentBindings({ AUTH_DEV_LOGIN_ENABLED: 'false' }),
            ),
        );

        expect(config.devLoginEnabled).toBe(false);
    });

    it('is disabled in production when the flag is absent', async () => {
        const config = await Effect.runPromise(
            parseAuthConfig(productionBindings()),
        );

        expect(config.devLoginEnabled).toBe(false);
    });

    it.each(['production', 'preview', 'test'] as const)(
        'fails when the flag is set in the %s environment, even on a loopback origin',
        async (environment) => {
            // Use an HTTPS loopback origin so only the environment check can fail.
            const error = await parseFailure(
                developmentBindings({
                    AUTH_ENVIRONMENT: environment,
                    AUTH_ORIGIN: 'https://localhost:8443',
                }),
            );

            expect(error).toBeInstanceOf(AuthConfigError);
            expect(error).toMatchObject({
                _tag: 'AuthConfigError',
                field: 'AUTH_DEV_LOGIN_ENABLED',
                reason: 'requires_development',
            });
        },
    );

    it('fails when the flag is set with the production origin', async () => {
        const error = await parseFailure(
            productionBindings({ AUTH_DEV_LOGIN_ENABLED: 'true' }),
        );

        expect(error).toBeInstanceOf(AuthConfigError);
        expect(error).toMatchObject({ field: 'AUTH_DEV_LOGIN_ENABLED' });
    });

    it.each([
        'https://larafeed.stanislas.cloud',
        'https://localhost.example.com',
        'https://127.0.0.1.nip.io',
        'https://dev.localhost',
    ])(
        'fails for development on the non-loopback origin %s',
        async (origin) => {
            const error = await parseFailure(
                developmentBindings({ AUTH_ORIGIN: origin }),
            );

            expect(error).toBeInstanceOf(AuthConfigError);
            expect(error).toMatchObject({
                _tag: 'AuthConfigError',
                field: 'AUTH_DEV_LOGIN_ENABLED',
                reason: 'requires_loopback_origin',
            });
        },
    );

    it.each(['TRUE', 'yes', '1', ''])(
        'rejects the unexpected flag value %j',
        async (value) => {
            const error = await parseFailure(
                developmentBindings({ AUTH_DEV_LOGIN_ENABLED: value }),
            );

            expect(error).toMatchObject({
                field: 'bindings',
                reason: 'invalid',
            });
        },
    );
});
