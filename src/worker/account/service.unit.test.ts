import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { Forbidden } from '../auth/errors';
import type { AuthenticatedSession } from '../auth/service';
import {
    AccountFreshAuthenticationRequired,
    AccountValidationError,
} from './errors';
import { AccountRepository } from './repository';
import { Account, FRESH_AUTHENTICATION_WINDOW_MS } from './service';

const currentTime = 2_000_000_000_000;
const session = (
    isAdmin = false,
    createdAt: number | null = currentTime,
): AuthenticatedSession => ({
    sessionId: 1,
    user: {
        id: 7,
        username: 'reader',
        displayName: 'Reader',
        isAdmin,
    },
    expiresAt: 2_100_000_000_000,
    ...(createdAt === null ? {} : { createdAt }),
    csrfTokenHash: new Uint8Array(32),
});
const profile = {
    id: 7,
    username: 'reader',
    email: 'reader@example.test',
    displayName: 'Reader',
    isAdmin: false,
    createdAt: 1,
};
type Repository = AccountRepository['Service'];
const repository = (): Repository =>
    ({
        getProfile: () => Effect.succeed(profile),
        updateProfile: (input: { email: string; displayName: string }) =>
            Effect.succeed({
                ...profile,
                email: input.email,
                displayName: input.displayName,
            }),
        wipeReaderData: () => Effect.void,
        deleteAccount: () => Effect.void,
        adminOverview: () =>
            Effect.succeed({ users: [], accessLinks: [], securityEvents: [] }),
        setUserDisabled: () =>
            Effect.succeed({
                ...profile,
                disabledAt: 1,
                passkeyCount: 1,
                subscriptionCount: 0,
            }),
    }) as unknown as Repository;
const buildService = (accountRepository: Repository = repository()) =>
    Effect.runSync(
        Account.make.pipe(
            Effect.provideService(AccountRepository, accountRepository),
        ),
    );
/** Runs `effect` with Effect's clock at `now`. */
const runAt = <A, E>(effect: Effect.Effect<A, E>, now = currentTime) =>
    Effect.runPromise(
        TestClock.setTime(now).pipe(
            Effect.andThen(effect),
            Effect.provide(TestClock.layer()),
        ),
    );

describe('account service', () => {
    it('normalizes valid profile fields and rejects invalid email', async () => {
        const service = buildService();

        await expect(
            Effect.runPromise(
                service.updateProfile(session(), {
                    email: ' READER@EXAMPLE.TEST ',
                    displayName: ' Updated Reader ',
                }),
            ),
        ).resolves.toMatchObject({
            email: 'reader@example.test',
            displayName: 'Updated Reader',
        });
        await expect(
            Effect.runPromise(
                service.updateProfile(session(), {
                    email: 'valid@example.test',
                    displayName: 'x'.repeat(255),
                }),
            ),
        ).resolves.toMatchObject({ displayName: 'x'.repeat(255) });
        await expect(
            Effect.runPromise(
                service.updateProfile(session(), {
                    email: 'invalid',
                    displayName: 'Reader',
                }),
            ),
        ).rejects.toMatchObject({
            _tag: 'AccountValidationError',
            field: 'email',
        });
        await expect(
            Effect.runPromise(
                service.updateProfile(session(), {
                    email: 'reader@example.test',
                    displayName: 'x'.repeat(256),
                }),
            ),
        ).rejects.toMatchObject({
            _tag: 'AccountValidationError',
            field: 'displayName',
        });
    });

    it('requires the exact username before destructive actions', async () => {
        const accountRepository = repository();
        const wipe = vi.spyOn(accountRepository, 'wipeReaderData');
        const remove = vi.spyOn(accountRepository, 'deleteAccount');
        const service = buildService(accountRepository);

        await expect(
            runAt(service.wipeReaderData(session(), 'wrong')),
        ).rejects.toBeInstanceOf(AccountValidationError);
        expect(wipe).not.toHaveBeenCalled();

        const stale = session(
            false,
            currentTime - FRESH_AUTHENTICATION_WINDOW_MS - 1,
        );
        await expect(
            runAt(service.wipeReaderData(stale, 'reader')),
        ).rejects.toBeInstanceOf(AccountFreshAuthenticationRequired);
        await expect(
            runAt(service.deleteAccount(session(false, null), 'reader')),
        ).rejects.toBeInstanceOf(AccountFreshAuthenticationRequired);
        expect(wipe).not.toHaveBeenCalled();
        expect(remove).not.toHaveBeenCalled();

        await expect(
            runAt(service.wipeReaderData(session(), ' reader ')),
        ).resolves.toMatchObject({ success: true });
        await expect(
            runAt(service.deleteAccount(session(), 'reader')),
        ).resolves.toMatchObject({ success: true });
    });

    it('keeps admin overview and lifecycle actions admin-only', async () => {
        const accounts = repository();
        const adminOverview = vi.spyOn(accounts, 'adminOverview');
        const service = buildService(accounts);

        await expect(
            Effect.runPromise(service.adminOverview(session(false))),
        ).rejects.toBeInstanceOf(Forbidden);
        // The overview's query is not even built for a non-admin.
        expect(adminOverview).not.toHaveBeenCalled();
        await expect(
            Effect.runPromise(service.adminOverview(session(true))),
        ).resolves.toMatchObject({ users: [] });
    });
});
