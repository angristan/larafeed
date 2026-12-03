import {
    and,
    asc,
    desc,
    eq,
    exists,
    gte,
    inArray,
    isNotNull,
    isNull,
    ne,
    notExists,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import {
    alias,
    integer,
    type SQLiteTable,
    sqliteTable,
} from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';
import { Forbidden } from '../auth/errors';
import {
    changedOne,
    changes,
    insertEvent,
    noTable,
    one,
} from '../auth/repository';
import { Database } from '../db/database';
import {
    feedSubscriptions,
    feeds,
    passkeys,
    securityEvents,
    sessions,
    subscriptionCategories,
    userAccessLinks,
    users,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { AccountConflict } from './errors';

// The OPML import tables belong to the opml module; these name only the
// columns an account wipe or deletion filters on.
const jobs = sqliteTable('jobs', { id: integer() });
const opmlImports = sqliteTable('opml_imports', { userId: integer() });
const opmlImportItems = sqliteTable('opml_import_items', {
    userId: integer(),
    jobId: integer(),
});

const FRESH_SESSION_MS = 5 * 60_000;
const l = userAccessLinks;
const otherUser = alias(users, 'other');

const profileFields = {
    id: users.id,
    username: users.username,
    email: users.email,
    displayName: users.displayName,
    isAdmin: users.isAdmin,
    createdAt: users.createdAt,
};
/**
 * Counts the rows of `table` that match `where`, per user. `where` stays a
 * nested condition: Drizzle drops the table names of top-level columns in a
 * single-table select, which would turn `users.id` into the counted table's id.
 */
const countPerUser = (table: SQLiteTable, where: SQL) =>
    sql<number>`(SELECT COUNT(*) FROM ${table} WHERE ${where})`.mapWith(Number);
const adminUserFields = {
    ...profileFields,
    disabledAt: users.disabledAt,
    passkeyCount: countPerUser(passkeys, eq(passkeys.userId, users.id)).as(
        'passkey_count',
    ),
    subscriptionCount: countPerUser(
        feedSubscriptions,
        eq(feedSubscriptions.userId, users.id),
    ).as('subscription_count'),
};

interface DestructiveAction {
    readonly userId: number;
    readonly sessionId: number;
    readonly eventId: number;
    readonly now: number;
}

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const adminUser = (userId: number) =>
        db.select(adminUserFields).from(users).where(eq(users.id, userId));
    const profile = (userId: number) =>
        db.select(profileFields).from(users).where(eq(users.id, userId));

    /** Another active admin remains when `users` loses its admin rights. */
    const anotherActiveAdmin = exists(
        db
            .select({ one })
            .from(otherUser)
            .where(
                and(
                    eq(otherUser.isAdmin, true),
                    isNull(otherUser.disabledAt),
                    ne(otherUser.id, users.id),
                ),
            ),
    );
    /** The session is the user's, live, and signed in within five minutes. */
    const freshSession = (input: DestructiveAction) =>
        exists(
            db
                .select({ one })
                .from(sessions)
                .where(
                    and(
                        eq(sessions.id, input.sessionId),
                        eq(sessions.userId, users.id),
                        isNull(sessions.revokedAt),
                        gte(sessions.createdAt, input.now - FRESH_SESSION_MS),
                    ),
                ),
        );
    /**
     * The first statement of the batch recorded event `eventId`: the
     * statements after it change nothing when the action was refused.
     */
    const recorded = (eventId: number, kind: string) =>
        exists(
            db
                .select({ one })
                .from(securityEvents)
                .where(
                    and(
                        eq(securityEvents.id, eventId),
                        eq(securityEvents.kind, kind),
                    ),
                ),
        );
    const deleteImportJobs = (input: DestructiveAction, kind: string) =>
        db.delete(jobs).where(
            and(
                inArray(
                    jobs.id,
                    db
                        .select({ id: opmlImportItems.jobId })
                        .from(opmlImportItems)
                        .where(
                            and(
                                eq(opmlImportItems.userId, input.userId),
                                isNotNull(opmlImportItems.jobId),
                            ),
                        ),
                ),
                recorded(input.eventId, kind),
            ),
        );
    /** Feeds nobody follows any more. */
    const deleteOrphanFeeds = (eventId: number, kind: string) =>
        db
            .delete(feeds)
            .where(
                and(
                    recorded(eventId, kind),
                    notExists(
                        db
                            .select({ one })
                            .from(feedSubscriptions)
                            .where(eq(feedSubscriptions.feedId, feeds.id)),
                    ),
                ),
            );

    return {
        getProfile: (userId: number) =>
            query(profile(userId).get()).pipe(
                Effect.flatMap((row) =>
                    row === undefined ? new NotFound() : Effect.succeed(row),
                ),
            ),

        updateProfile: Effect.fnUntraced(function* (input: {
            readonly userId: number;
            readonly email: string;
            readonly displayName: string;
            readonly eventId: number;
            readonly now: number;
        }) {
            const duplicate = alias(users, 'duplicate');
            const [, , rows] = yield* batch([
                db
                    .update(users)
                    .set({
                        email: input.email,
                        displayName: input.displayName,
                        updatedAt: input.now,
                    })
                    .where(
                        and(
                            eq(users.id, input.userId),
                            isNull(users.disabledAt),
                            notExists(
                                db
                                    .select({ one })
                                    .from(duplicate)
                                    .where(
                                        and(
                                            sql`${duplicate.email} = ${input.email} COLLATE NOCASE`,
                                            ne(duplicate.id, input.userId),
                                        ),
                                    ),
                            ),
                            or(
                                ne(users.email, input.email),
                                ne(users.displayName, input.displayName),
                            ),
                        ),
                    ),
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: input.userId,
                        actorUserId: input.userId,
                        kind: 'account.profile.updated',
                        now: input.now,
                    },
                    noTable,
                    changedOne,
                ),
                profile(input.userId),
            ]);
            const updated = rows[0];
            if (updated === undefined) return yield* new NotFound();
            // Unchanged values mean the update was refused.
            if (
                updated.email.toLocaleLowerCase() !==
                input.email.toLocaleLowerCase()
            ) {
                return yield* new AccountConflict({ field: 'email' });
            }
            if (updated.displayName !== input.displayName) {
                return yield* new AccountConflict();
            }
            return updated;
        }),

        /** Deletes the user's subscriptions, categories, and OPML imports. */
        wipeReaderData: Effect.fnUntraced(function* (input: DestructiveAction) {
            const kind = 'account.reader.wiped';
            const recordedWipe = recorded(input.eventId, kind);
            const [event] = yield* batch([
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: users.id,
                        actorUserId: users.id,
                        kind,
                        now: input.now,
                    },
                    users,
                    and(
                        eq(users.id, input.userId),
                        isNull(users.disabledAt),
                        freshSession(input),
                    ),
                ),
                deleteImportJobs(input, kind),
                db
                    .delete(opmlImports)
                    .where(
                        and(eq(opmlImports.userId, input.userId), recordedWipe),
                    ),
                db
                    .delete(feedSubscriptions)
                    .where(
                        and(
                            eq(feedSubscriptions.userId, input.userId),
                            recordedWipe,
                        ),
                    ),
                db
                    .delete(subscriptionCategories)
                    .where(
                        and(
                            eq(subscriptionCategories.userId, input.userId),
                            recordedWipe,
                        ),
                    ),
                deleteOrphanFeeds(input.eventId, kind),
            ]);
            if (changes(event) !== 1) return yield* new AccountConflict();
        }),

        deleteAccount: Effect.fnUntraced(function* (input: DestructiveAction) {
            const kind = 'account.deleted';
            const [event, , deleted] = yield* batch([
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId: users.id,
                        actorUserId: users.id,
                        kind,
                        now: input.now,
                    },
                    users,
                    and(
                        eq(users.id, input.userId),
                        isNull(users.disabledAt),
                        or(eq(users.isAdmin, false), anotherActiveAdmin),
                        freshSession(input),
                    ),
                ),
                deleteImportJobs(input, kind),
                db
                    .delete(users)
                    .where(
                        and(
                            eq(users.id, input.userId),
                            exists(
                                db
                                    .select({ one })
                                    .from(securityEvents)
                                    .where(
                                        and(
                                            eq(
                                                securityEvents.id,
                                                input.eventId,
                                            ),
                                            eq(securityEvents.kind, kind),
                                            eq(securityEvents.userId, users.id),
                                        ),
                                    ),
                            ),
                        ),
                    )
                    .returning({ id: users.id }),
                deleteOrphanFeeds(input.eventId, kind),
            ]);
            if (changes(event) === 1 && deleted.length === 1) return;
            const existing = yield* query(
                db
                    .select({ id: users.id })
                    .from(users)
                    .where(eq(users.id, input.userId))
                    .get(),
            );
            return yield* existing === undefined
                ? new NotFound()
                : new AccountConflict();
        }),

        adminOverview: () =>
            batch([
                db
                    .select(adminUserFields)
                    .from(users)
                    .orderBy(asc(users.createdAt), asc(users.id))
                    .limit(100),
                db
                    .select({
                        id: l.id,
                        userId: l.userId,
                        username: users.username,
                        purpose: l.purpose,
                        expiresAt: l.expiresAt,
                        consumedAt: l.consumedAt,
                        revokedAt: l.revokedAt,
                        createdAt: l.createdAt,
                    })
                    .from(l)
                    .innerJoin(users, eq(users.id, l.userId))
                    .orderBy(desc(l.createdAt), desc(l.id))
                    .limit(100),
                db
                    .select({
                        id: securityEvents.id,
                        userId: securityEvents.userId,
                        actorUserId: securityEvents.actorUserId,
                        kind: securityEvents.kind,
                        createdAt: securityEvents.createdAt,
                    })
                    .from(securityEvents)
                    .orderBy(
                        desc(securityEvents.createdAt),
                        desc(securityEvents.id),
                    )
                    .limit(100),
            ]).pipe(
                Effect.map(([users, accessLinks, securityEvents]) => ({
                    users,
                    accessLinks,
                    securityEvents,
                })),
            ),

        setUserDisabled: Effect.fnUntraced(function* (input: {
            readonly actorUserId: number;
            readonly targetUserId: number;
            readonly disabled: boolean;
            readonly eventId: number;
            readonly now: number;
        }) {
            const userId = input.targetUserId;
            const target = yield* query(adminUser(userId).get());
            if (target === undefined) return yield* new NotFound();
            if (userId === input.actorUserId) return yield* new Forbidden();
            if ((target.disabledAt !== null) === input.disabled) return target;

            const update = input.disabled
                ? db
                      .update(users)
                      .set({ disabledAt: input.now, updatedAt: input.now })
                      .where(
                          and(
                              eq(users.id, userId),
                              isNull(users.disabledAt),
                              or(eq(users.isAdmin, false), anotherActiveAdmin),
                          ),
                      )
                : db
                      .update(users)
                      .set({ disabledAt: null, updatedAt: input.now })
                      .where(
                          and(
                              eq(users.id, userId),
                              isNotNull(users.disabledAt),
                          ),
                      );
            // A disabled user keeps no way back in. The read before these
            // statements does not depend on them.
            const revokes = input.disabled
                ? [
                      db
                          .update(sessions)
                          .set({ revokedAt: input.now })
                          .where(
                              and(
                                  eq(sessions.userId, userId),
                                  isNull(sessions.revokedAt),
                              ),
                          ),
                      db
                          .update(l)
                          .set({ revokedAt: input.now })
                          .where(
                              and(
                                  eq(l.userId, userId),
                                  isNull(l.consumedAt),
                                  isNull(l.revokedAt),
                              ),
                          ),
                  ]
                : [];
            const [updated, event, rows] = yield* batch([
                update,
                insertEvent(
                    db,
                    {
                        id: input.eventId,
                        userId,
                        actorUserId: input.actorUserId,
                        kind: input.disabled
                            ? 'account.disabled'
                            : 'account.reactivated',
                        now: input.now,
                    },
                    noTable,
                    changedOne,
                ),
                adminUser(userId),
                ...revokes,
            ]);
            if (changes(updated) === 0 && changes(event) === 0) {
                return yield* new AccountConflict();
            }
            const current = rows[0];
            if (changes(updated) !== 1 || changes(event) !== 1 || !current) {
                return yield* new InvariantError({
                    operation: 'account.admin.user.setDisabled',
                });
            }
            return current;
        }),
    };
});

export class AccountRepository extends Context.Service<AccountRepository>()(
    'larafeed/AccountRepository',
    { make },
) {
    static readonly layer = Layer.effect(AccountRepository, make);
}
