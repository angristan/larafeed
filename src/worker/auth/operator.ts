import { and, eq, isNull, notExists } from 'drizzle-orm';
import { Clock, Effect } from 'effect';

import { Database } from '../db/database';
import { userAccessLinks, users } from '../db/schema';
import { NotFound, ValidationError } from '../errors';
import type { AuthConfig } from './config';
import {
    generateRandomToken,
    generateSafeId,
    sha256Bytes,
    timingSafeEqual,
} from './crypto';
import { AuthConflict, Forbidden } from './errors';
import {
    accessLinkRow,
    changedOne,
    insertEvent,
    noTable,
    one,
    requireOneEach,
    userRow,
} from './repository';

export const OPERATOR_ACCESS_LINK_TTL_MS = 30 * 60 * 1_000;

export interface InitialAdminAccessInput {
    readonly mode: 'initial-admin';
    readonly username: string;
    readonly email: string;
    readonly displayName: string;
}

export interface RecoverAdminAccessInput {
    readonly mode: 'recover-admin';
    readonly userId: number;
}

export type AuthOperatorAccessInput =
    | InitialAdminAccessInput
    | RecoverAdminAccessInput;

const l = userAccessLinks;

const validName = (value: string, maximum: number): boolean =>
    value.trim() === value && value.length > 0 && value.length <= maximum;

/**
 * Bootstrap access for the operator, who holds AUTH_OPERATOR_SECRET: the
 * first admin's enrollment link, and recovery links for admins.
 */
export const makeAuthOperator = (config: AuthConfig, operatorSecret: string) =>
    Effect.gen(function* () {
        const { db, batch } = yield* Database;

        const authorize = Effect.fn('auth.operator.authorize')(function* (
            authorizationHeader: string | undefined,
        ) {
            const hasBearerScheme =
                authorizationHeader?.startsWith('Bearer ') === true;
            const suppliedSecret = hasBearerScheme
                ? (authorizationHeader?.slice('Bearer '.length) ?? '')
                : '';
            const [expectedHash, suppliedHash] = yield* Effect.all([
                sha256Bytes(operatorSecret),
                sha256Bytes(suppliedSecret),
            ]);
            if (
                !hasBearerScheme ||
                operatorSecret.length === 0 ||
                suppliedSecret.length === 0 ||
                !timingSafeEqual(expectedHash, suppliedHash)
            ) {
                return yield* new Forbidden();
            }
        });

        /** A new link's identifiers, plaintext token, and times. */
        const newLink = Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            const plaintextToken = yield* generateRandomToken();
            return {
                linkId: yield* generateSafeId(),
                eventId: yield* generateSafeId(),
                plaintextToken,
                tokenHash: yield* sha256Bytes(plaintextToken),
                now,
                expiresAt: now + OPERATOR_ACCESS_LINK_TTL_MS,
            };
        });
        const linkUrl = (path: 'enroll' | 'recover', token: string) =>
            `${config.origin}/auth/${path}#token=${encodeURIComponent(token)}`;

        const createInitialAdminLink = Effect.fn(
            'auth.operator.createInitialAdmin',
        )(function* (input: InitialAdminAccessInput) {
            if (
                !validName(input.username, 100) ||
                !validName(input.email, 320) ||
                !validName(input.displayName, 200)
            ) {
                return yield* new ValidationError();
            }
            const userId = yield* generateSafeId();
            const handle = yield* generateRandomToken().pipe(
                Effect.flatMap((token) => sha256Bytes(token)),
            );
            const link = yield* newLink;
            const { linkId, now } = link;
            yield* batch([
                // Only while the database has no user at all.
                db.insert(users).select(
                    db
                        .select(
                            userRow(
                                {
                                    id: userId,
                                    handle,
                                    username: input.username,
                                    email: input.email,
                                    displayName: input.displayName,
                                    isAdmin: true,
                                },
                                now,
                            ),
                        )
                        .from(noTable)
                        .where(notExists(db.select({ one }).from(users))),
                ),
                db.insert(l).select(
                    db
                        .select(
                            accessLinkRow({
                                id: linkId,
                                userId: users.id,
                                createdByUserId: null,
                                purpose: 'enrollment',
                                tokenHash: link.tokenHash,
                                expiresAt: link.expiresAt,
                                now,
                            }),
                        )
                        .from(users)
                        .where(
                            and(
                                eq(users.id, userId),
                                eq(users.isAdmin, true),
                                isNull(users.disabledAt),
                                changedOne,
                            ),
                        ),
                ),
                insertEvent(
                    db,
                    {
                        id: link.eventId,
                        userId,
                        actorUserId: null,
                        kind: 'operator.initial_admin_enrollment_created',
                        metadata: { linkId },
                        now,
                    },
                    l,
                    and(
                        eq(l.id, linkId),
                        eq(l.userId, userId),
                        eq(l.purpose, 'enrollment'),
                        changedOne,
                    ),
                ),
            ]).pipe(
                Effect.flatMap(
                    requireOneEach(
                        'operator.initialAdmin',
                        () => new AuthConflict(),
                    ),
                ),
            );
            return {
                id: linkId,
                userId,
                purpose: 'enrollment' as const,
                url: linkUrl('enroll', link.plaintextToken),
                expiresAt: link.expiresAt,
            };
        });

        const createRecoveryLink = Effect.fn('auth.operator.createRecovery')(
            function* ({ userId }: RecoverAdminAccessInput) {
                if (!Number.isSafeInteger(userId) || userId <= 0) {
                    return yield* new ValidationError();
                }
                const link = yield* newLink;
                const { linkId, now } = link;
                yield* batch([
                    db.insert(l).select(
                        db
                            .select(
                                accessLinkRow({
                                    id: linkId,
                                    userId: users.id,
                                    createdByUserId: null,
                                    purpose: 'recovery',
                                    tokenHash: link.tokenHash,
                                    expiresAt: link.expiresAt,
                                    now,
                                }),
                            )
                            .from(users)
                            .where(
                                and(
                                    eq(users.id, userId),
                                    eq(users.isAdmin, true),
                                    isNull(users.disabledAt),
                                ),
                            ),
                    ),
                    insertEvent(
                        db,
                        {
                            id: link.eventId,
                            userId,
                            actorUserId: null,
                            kind: 'operator.admin_recovery_created',
                            metadata: { linkId },
                            now,
                        },
                        l,
                        and(
                            eq(l.id, linkId),
                            eq(l.userId, userId),
                            eq(l.purpose, 'recovery'),
                            changedOne,
                        ),
                    ),
                ]).pipe(
                    Effect.flatMap(
                        requireOneEach(
                            'operator.recoverAdmin',
                            () => new NotFound(),
                        ),
                    ),
                );
                return {
                    id: linkId,
                    userId,
                    purpose: 'recovery' as const,
                    url: linkUrl('recover', link.plaintextToken),
                    expiresAt: link.expiresAt,
                };
            },
        );

        return {
            createAccessLink: Effect.fn('auth.operator.createAccessLink')(
                function* (
                    authorizationHeader: string | undefined,
                    input: AuthOperatorAccessInput,
                ) {
                    yield* authorize(authorizationHeader);
                    return input.mode === 'initial-admin'
                        ? yield* createInitialAdminLink(input)
                        : yield* createRecoveryLink(input);
                },
            ),
        };
    });

export type AuthOperator = Effect.Success<ReturnType<typeof makeAuthOperator>>;
