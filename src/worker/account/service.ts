import {
    AccountActionResponse,
    AccountProfile,
    AdminOverviewResponse,
} from '@shared/schemas/account';
import { Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import { Forbidden } from '../auth/errors';
import type { AuthenticatedSession } from '../auth/service';
import {
    AccountFreshAuthenticationRequired,
    AccountValidationError,
} from './errors';
import { AccountRepository } from './repository';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export const FRESH_AUTHENTICATION_WINDOW_MS = 5 * 60 * 1_000;

const requireAdmin = (
    session: AuthenticatedSession,
): Effect.Effect<void, Forbidden> =>
    session.user.isAdmin ? Effect.void : Effect.fail(new Forbidden());

/** The session signed in within the last five minutes. */
const requireFreshAuthentication = (
    session: AuthenticatedSession,
    now: number,
) =>
    session.createdAt !== undefined &&
    session.createdAt <= now &&
    session.createdAt >= now - FRESH_AUTHENTICATION_WINDOW_MS
        ? Effect.void
        : Effect.fail(new AccountFreshAuthenticationRequired());

const confirm = (session: AuthenticatedSession, confirmation: string) =>
    confirmation.trim() === session.user.username
        ? Effect.void
        : Effect.fail(new AccountValidationError({ field: 'confirmation' }));

const make = Effect.gen(function* () {
    const repository = yield* AccountRepository;

    /** Checks a wipe or deletion, then returns what the repository needs. */
    const destructiveAction = Effect.fnUntraced(function* (
        session: AuthenticatedSession,
        confirmation: string,
    ) {
        const now = yield* Clock.currentTimeMillis;
        yield* requireFreshAuthentication(session, now);
        yield* confirm(session, confirmation);
        return {
            userId: session.user.id,
            sessionId: session.sessionId,
            eventId: yield* generateSafeId(),
            now,
        };
    });
    const done = AccountActionResponse.make({ success: true });

    return {
        getProfile: (session: AuthenticatedSession) =>
            repository
                .getProfile(session.user.id)
                .pipe(Effect.map((profile) => AccountProfile.make(profile))),

        updateProfile: Effect.fnUntraced(function* (
            session: AuthenticatedSession,
            input: { readonly email: string; readonly displayName: string },
        ) {
            const email = input.email.trim().toLocaleLowerCase();
            const displayName = input.displayName.trim();
            if (!EMAIL_PATTERN.test(email) || email.length > 320) {
                return yield* new AccountValidationError({ field: 'email' });
            }
            if (displayName.length < 1 || displayName.length > 255) {
                return yield* new AccountValidationError({
                    field: 'displayName',
                });
            }
            const updated = yield* repository.updateProfile({
                userId: session.user.id,
                email,
                displayName,
                eventId: yield* generateSafeId(),
                now: yield* Clock.currentTimeMillis,
            });
            return AccountProfile.make(updated);
        }),

        wipeReaderData: (session: AuthenticatedSession, confirmation: string) =>
            destructiveAction(session, confirmation).pipe(
                Effect.flatMap(repository.wipeReaderData),
                Effect.as(done),
            ),

        deleteAccount: (session: AuthenticatedSession, confirmation: string) =>
            destructiveAction(session, confirmation).pipe(
                Effect.flatMap(repository.deleteAccount),
                Effect.as(done),
            ),

        adminOverview: (session: AuthenticatedSession) =>
            requireAdmin(session).pipe(
                Effect.andThen(() => repository.adminOverview()),
                Effect.map((overview) => AdminOverviewResponse.make(overview)),
            ),

        setUserDisabled: (
            session: AuthenticatedSession,
            input: { readonly userId: number; readonly disabled: boolean },
        ) =>
            requireAdmin(session).pipe(
                Effect.andThen(
                    Effect.all({
                        eventId: generateSafeId(),
                        now: Clock.currentTimeMillis,
                    }),
                ),
                Effect.flatMap(({ eventId, now }) =>
                    repository.setUserDisabled({
                        actorUserId: session.user.id,
                        targetUserId: input.userId,
                        disabled: input.disabled,
                        eventId,
                        now,
                    }),
                ),
            ),
    };
});

export class Account extends Context.Service<Account>()('larafeed/Account', {
    make,
}) {
    /** The service with its repository; it still needs the Database. */
    static readonly layer = Layer.effect(Account, make).pipe(
        Layer.provide(AccountRepository.layer),
    );
}

export type AccountService = Account['Service'];
