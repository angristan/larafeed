/** What an admin does with access links: create and revoke them. */
import { and, eq, exists, isNull, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { Database } from '../db/database';
import { users } from '../db/schema';
import { NotFound } from '../errors';
import { AuthConflict, Forbidden } from './errors';
import {
    accessLinkRow,
    changedOne,
    insertEvent,
    isActiveUser,
    l,
    type NewUser,
    nocase,
    one,
    requireOneEach,
    userRow,
} from './sql';

const actor = alias(users, 'actor');
const isActiveAdmin = (actorUserId: number) =>
    and(
        eq(actor.id, actorUserId),
        eq(actor.isAdmin, true),
        isNull(actor.disabledAt),
    );

export const makeAccessLinkQueries = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const activeAdmin = (actorUserId: number) =>
        exists(
            db.select({ one }).from(actor).where(isActiveAdmin(actorUserId)),
        );

    return {
        /** Creates a user and their enrollment link, as an active admin. */
        createEnrollmentLink: Effect.fn('auth.access.createEnrollment')(
            function* (input: {
                readonly actorUserId: number;
                readonly user: NewUser;
                readonly linkId: number;
                readonly tokenHash: Uint8Array;
                readonly eventId: number;
                readonly now: number;
                readonly expiresAt: number;
            }) {
                const { actorUserId, user, linkId, now } = input;
                const duplicate = yield* query(
                    db
                        .select({ id: users.id })
                        .from(users)
                        .where(
                            or(
                                nocase(users.username, user.username),
                                nocase(users.email, user.email),
                            ),
                        )
                        .get(),
                );
                if (duplicate !== undefined) return yield* new AuthConflict();
                return yield* batch([
                    db
                        .insert(users)
                        .select(
                            db
                                .select(userRow(user, now))
                                .from(actor)
                                .where(isActiveAdmin(actorUserId)),
                        ),
                    db.insert(l).select(
                        db
                            .select(
                                accessLinkRow({
                                    id: linkId,
                                    userId: users.id,
                                    createdByUserId: actorUserId,
                                    purpose: 'enrollment',
                                    tokenHash: input.tokenHash,
                                    expiresAt: input.expiresAt,
                                    now,
                                }),
                            )
                            .from(users)
                            .where(
                                and(
                                    eq(users.id, user.id),
                                    changedOne,
                                    activeAdmin(actorUserId),
                                ),
                            ),
                    ),
                    insertEvent(
                        db,
                        {
                            id: input.eventId,
                            userId: user.id,
                            actorUserId,
                            kind: 'access.enrollment_created',
                            metadata: { linkId },
                            now,
                        },
                        l,
                        and(
                            eq(l.id, linkId),
                            eq(l.userId, user.id),
                            changedOne,
                            activeAdmin(actorUserId),
                        ),
                    ),
                ]).pipe(
                    Effect.flatMap(
                        requireOneEach(
                            'access.createEnrollment',
                            () => new Forbidden(),
                        ),
                    ),
                );
            },
        ),

        /** Creates a recovery link for an active user, as an active admin. */
        createRecoveryLink: (input: {
            readonly actorUserId: number;
            readonly targetUserId: number;
            readonly linkId: number;
            readonly tokenHash: Uint8Array;
            readonly eventId: number;
            readonly now: number;
            readonly expiresAt: number;
        }) =>
            batch([
                db.insert(l).select(
                    db
                        .select(
                            accessLinkRow({
                                id: input.linkId,
                                userId: users.id,
                                createdByUserId: input.actorUserId,
                                purpose: 'recovery',
                                tokenHash: input.tokenHash,
                                expiresAt: input.expiresAt,
                                now: input.now,
                            }),
                        )
                        .from(users)
                        .where(
                            and(
                                isActiveUser(input.targetUserId),
                                activeAdmin(input.actorUserId),
                            ),
                        ),
                ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: input.targetUserId,
                        actorUserId: input.actorUserId,
                        kind: 'access.recovery_created',
                        metadata: { linkId: input.linkId },
                        now: input.now,
                    },
                    l,
                    and(
                        eq(l.id, input.linkId),
                        eq(l.userId, input.targetUserId),
                        changedOne,
                        activeAdmin(input.actorUserId),
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach(
                        'access.createRecovery',
                        () => new NotFound(),
                    ),
                ),
            ),

        /** Revokes an unused access link, as an active admin. */
        revokeAccessLink: (input: {
            readonly actorUserId: number;
            readonly linkId: number;
            readonly eventId: number;
            readonly now: number;
        }) =>
            batch([
                db
                    .update(l)
                    .set({ revokedAt: input.now })
                    .where(
                        and(
                            eq(l.id, input.linkId),
                            isNull(l.consumedAt),
                            isNull(l.revokedAt),
                            activeAdmin(input.actorUserId),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: l.userId,
                        actorUserId: input.actorUserId,
                        kind: 'access.revoked',
                        metadata: { linkId: input.linkId },
                        now: input.now,
                    },
                    l,
                    and(
                        eq(l.id, input.linkId),
                        eq(l.revokedAt, input.now),
                        changedOne,
                        activeAdmin(input.actorUserId),
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach('access.revoke', () => new NotFound()),
                ),
            ),
    };
});
