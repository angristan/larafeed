import { type Column, is, SQL, sql } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import { drizzle } from 'drizzle-orm/d1';
import { Context, Effect, Layer } from 'effect';

import { StorageError } from '../errors';
import { makeD1 } from '../infrastructure/d1';

const make = (d1: D1Database) => {
    const db = drizzle(d1, { casing: 'snake_case' });
    const attempt = <A>(evaluate: () => PromiseLike<A>) =>
        Effect.tryPromise({
            try: evaluate,
            catch: (cause) => new StorageError({ cause }),
        });

    return {
        db,
        // TEMPORARY: raw D1 for the read-state writes until the read model
        // moves to entry_interactions.read_at.
        d1: makeD1(d1),
        /** Runs one query builder. */
        query: <A>(query: PromiseLike<A>) => attempt(() => query),
        /**
         * Runs the queries in one D1 batch. D1 has no interactive
         * transactions; a batch is its unit of atomicity.
         */
        batch: <
            T extends readonly [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]],
        >(
            queries: T,
        ): Effect.Effect<BatchResponse<T>, StorageError> =>
            attempt(() => db.batch(queries)),
    };
};

export type Db = ReturnType<typeof make>['db'];

/**
 * `column IN (...ids)` with the IDs bound as one JSON array: D1 allows at
 * most 100 bound parameters per statement.
 */
export const inIds = (column: Column, ids: readonly number[]): SQL =>
    sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/**
 * The fields of an INSERT ... SELECT, which lists every column in table
 * order. Each computed value is aliased by its key: Drizzle's types reject
 * unaliased SQL in a nested select.
 */
export const insertRow = <T extends Record<string, unknown>>(fields: T) =>
    Object.fromEntries(
        Object.entries(fields).map(([key, field]) => [
            key,
            is(field, SQL) ? field.as(key) : field,
        ]),
    ) as {
        [K in keyof T]: T[K] extends SQL<infer V> ? SQL.Aliased<V> : T[K];
    };

export class Database extends Context.Service<
    Database,
    ReturnType<typeof make>
>()('larafeed/Database') {
    static readonly layer = (d1: D1Database) =>
        Layer.sync(Database, () => make(d1));
}
