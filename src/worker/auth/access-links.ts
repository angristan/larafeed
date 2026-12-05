/** Enrollment and recovery links, which an admin creates and revokes. */
import { Effect } from 'effect';

import { ValidationError } from '../errors';
import type { AuthConfig } from './config';
import { Forbidden } from './errors';
import { AuthRepository } from './repository';
import type { AuthenticatedSession } from './session';
import { hash, now, safeId, token, validName } from './shared';

export const ACCESS_LINK_TTL_MS = 30 * 60 * 1_000;

const requireAdmin = (session: AuthenticatedSession) =>
    session.user.isAdmin ? Effect.void : Effect.fail(new Forbidden());

export const makeAccessLinks = (config: AuthConfig) =>
    Effect.gen(function* () {
        const repository = yield* AuthRepository;

        return {
            createEnrollmentLink: Effect.fn('auth.access.createEnrollment')(
                function* (
                    session: AuthenticatedSession,
                    input: {
                        readonly username: string;
                        readonly email: string;
                        readonly displayName: string;
                        readonly isAdmin: boolean;
                    },
                ) {
                    yield* requireAdmin(session);
                    if (
                        !validName(input.username, 100) ||
                        !validName(input.email, 320) ||
                        !validName(input.displayName, 200)
                    ) {
                        return yield* new ValidationError();
                    }
                    const at = yield* now;
                    const plaintextToken = yield* token();
                    const userId = yield* safeId();
                    const linkId = yield* safeId();
                    const expiresAt = at + ACCESS_LINK_TTL_MS;
                    yield* repository.createEnrollmentLink({
                        actorUserId: session.user.id,
                        user: {
                            ...input,
                            id: userId,
                            handle: yield* hash(yield* token()),
                        },
                        linkId,
                        tokenHash: yield* hash(plaintextToken),
                        eventId: yield* safeId(),
                        now: at,
                        expiresAt,
                    });
                    return {
                        id: linkId,
                        userId,
                        purpose: 'enrollment' as const,
                        url: `${config.origin}/auth/enroll#token=${encodeURIComponent(plaintextToken)}`,
                        expiresAt,
                    };
                },
            ),

            createRecoveryLink: Effect.fn('auth.access.createRecovery')(
                function* (
                    session: AuthenticatedSession,
                    targetUserId: number,
                ) {
                    yield* requireAdmin(session);
                    const at = yield* now;
                    const plaintextToken = yield* token();
                    const linkId = yield* safeId();
                    const expiresAt = at + ACCESS_LINK_TTL_MS;
                    yield* repository.createRecoveryLink({
                        actorUserId: session.user.id,
                        targetUserId,
                        linkId,
                        tokenHash: yield* hash(plaintextToken),
                        eventId: yield* safeId(),
                        now: at,
                        expiresAt,
                    });
                    return {
                        id: linkId,
                        userId: targetUserId,
                        purpose: 'recovery' as const,
                        url: `${config.origin}/auth/recover#token=${encodeURIComponent(plaintextToken)}`,
                        expiresAt,
                    };
                },
            ),

            revokeAccessLink: Effect.fn('auth.access.revoke')(function* (
                session: AuthenticatedSession,
                linkId: number,
            ) {
                yield* requireAdmin(session);
                yield* repository.revokeAccessLink({
                    actorUserId: session.user.id,
                    linkId,
                    eventId: yield* safeId(),
                    now: yield* now,
                });
            }),
        };
    });
