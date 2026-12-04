import { and, eq, ne, notExists, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { InvariantError, NotFound } from '../errors';
import { SubscriptionConflict } from './errors';
import { makeFilterQueries } from './filter-queries';
import { makeManagementQueries } from './management-queries';
import { makeMoveQueries } from './move-queries';
import { c, categories, categoryExists, f, fs, one, ownedBy } from './sql';
import { makeSubscribeQueries } from './subscribe-queries';

export type { MoveSubscriptionStateInput } from './move-queries';
export type { DiscoveredFeedInput } from './subscribe-queries';

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    return {
        ...(yield* makeManagementQueries),

        createCategory: Effect.fn('subscriptions.category.create')(function* (
            id: number,
            userId: number,
            name: string,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const [created] = yield* query(
                db
                    .insert(c)
                    .values({
                        id,
                        userId,
                        name,
                        createdAt: now,
                        updatedAt: now,
                    })
                    .onConflictDoNothing()
                    .returning({ id: c.id, name: c.name }),
            );
            if (created === undefined) {
                return yield* new SubscriptionConflict({
                    reason: 'category_name_exists',
                });
            }
            return { ...created, subscriptionCount: 0 };
        }),

        findOrCreateCategory: Effect.fn('subscriptions.category.findOrCreate')(
            function* (id: number, userId: number, name: string) {
                const now = yield* Clock.currentTimeMillis;
                const [, [category]] = yield* batch([
                    db
                        .insert(c)
                        .values({
                            id,
                            userId,
                            name,
                            createdAt: now,
                            updatedAt: now,
                        })
                        .onConflictDoNothing(),
                    categories(
                        db,
                        and(
                            eq(c.userId, userId),
                            sql`${c.name} = ${name} COLLATE NOCASE`,
                        ),
                    ),
                ]);
                if (category === undefined) {
                    return yield* new InvariantError({
                        operation: 'subscriptions.category.findOrCreate',
                    });
                }
                return category;
            },
        ),

        updateCategory: Effect.fn('subscriptions.category.update')(function* (
            userId: number,
            categoryId: number,
            name: string,
        ) {
            const [duplicate] = yield* query(
                db
                    .select({ id: c.id })
                    .from(c)
                    .where(
                        and(
                            eq(c.userId, userId),
                            ne(c.id, categoryId),
                            sql`${c.name} = ${name} COLLATE NOCASE`,
                        ),
                    )
                    .limit(1),
            );
            if (duplicate !== undefined) {
                return yield* new SubscriptionConflict({
                    reason: 'category_name_exists',
                });
            }
            const now = yield* Clock.currentTimeMillis;
            const owned = and(eq(c.userId, userId), eq(c.id, categoryId));
            const [, [category]] = yield* batch([
                db.update(c).set({ name, updatedAt: now }).where(owned),
                categories(db, owned),
            ]);
            if (category === undefined) return yield* new NotFound();
            return category;
        }),

        deleteCategory: Effect.fn('subscriptions.category.delete')(function* (
            userId: number,
            categoryId: number,
        ) {
            const owned = and(eq(c.userId, userId), eq(c.id, categoryId));
            const [category] = yield* query(categories(db, owned));
            if (category === undefined) return yield* new NotFound();
            const inUse = new SubscriptionConflict({
                reason: 'category_in_use',
            });
            if (category.subscriptionCount > 0) return yield* inUse;
            const deleted = yield* query(
                db
                    .delete(c)
                    .where(
                        and(
                            owned,
                            notExists(
                                db
                                    .select({ one })
                                    .from(fs)
                                    .where(
                                        and(
                                            eq(fs.userId, userId),
                                            eq(fs.categoryId, categoryId),
                                        ),
                                    ),
                            ),
                        ),
                    )
                    .returning({ id: c.id }),
            );
            if (deleted.length === 0) return yield* inUse;
        }),

        ...(yield* makeSubscribeQueries),

        updateSubscription: Effect.fn('subscriptions.update')(function* (
            userId: number,
            feedId: number,
            categoryId: number,
            customFeedName: string | null,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const updated = yield* query(
                db
                    .update(fs)
                    .set({ categoryId, customFeedName, updatedAt: now })
                    .where(
                        and(
                            ownedBy(userId, feedId),
                            categoryExists(db, userId, categoryId),
                        ),
                    )
                    .returning({ feedId: fs.feedId }),
            );
            if (updated.length !== 1) return yield* new NotFound();
        }),

        unsubscribe: Effect.fn('subscriptions.unsubscribe')(function* (
            userId: number,
            feedId: number,
        ) {
            const [deleted] = yield* batch([
                db
                    .delete(fs)
                    .where(ownedBy(userId, feedId))
                    .returning({ feedId: fs.feedId }),
                db
                    .delete(f)
                    .where(
                        and(
                            eq(f.id, feedId),
                            notExists(
                                db
                                    .select({ one })
                                    .from(fs)
                                    .where(eq(fs.feedId, feedId)),
                            ),
                        ),
                    ),
            ]);
            if (deleted.length === 0) return yield* new NotFound();
        }),

        ...(yield* makeMoveQueries),

        ...(yield* makeFilterQueries),
    };
});

export class SubscriptionRepository extends Context.Service<SubscriptionRepository>()(
    'larafeed/SubscriptionRepository',
    { make },
) {
    static readonly layer = Layer.effect(SubscriptionRepository, make);
}
