import { type Column, fillPlaceholders, is, SQL, sql } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import { drizzle } from 'drizzle-orm/d1';
import { Context, Effect, Layer } from 'effect';

import { StorageError } from '../errors';

const make = (d1: D1Database) => {
    const db = drizzle(d1, { casing: 'snake_case' });
    const attempt = <A>(evaluate: () => PromiseLike<A>) =>
        Effect.tryPromise({
            try: evaluate,
            catch: (cause) => new StorageError({ cause }),
        });

    return {
        db,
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
        /**
         * Runs `statements`, then `last`, in one D1 batch, and returns the
         * result of `last`.
         */
        batchThen: <A>(
            statements: readonly BatchItem<'sqlite'>[],
            last: BatchItem<'sqlite'> & PromiseLike<A>,
        ): Effect.Effect<A, StorageError> => {
            const queries: BatchItem<'sqlite'>[] = [...statements, last];
            return attempt(() =>
                db.batch(
                    queries as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]],
                ),
            ).pipe(Effect.map((results) => results.at(-1) as A));
        },
        /**
         * Runs statements in one D1 batch and returns D1's own results, for
         * a batch that needs only `meta.changes` and plain rows.
         */
        runBatch: (
            statements: readonly (Statement | { toSQL(): Statement })[],
        ): Effect.Effect<D1Result<Record<string, unknown>>[], StorageError> =>
            attempt(() =>
                d1.batch(
                    statements.map((statement) => {
                        const { sql, params } =
                            'toSQL' in statement
                                ? statement.toSQL()
                                : statement;
                        return d1.prepare(sql).bind(...params);
                    }),
                ),
            ),
    };
};

export interface Statement {
    readonly sql: string;
    readonly params: unknown[];
}

/**
 * Builds a query's SQL once and binds it per call, for a batch that repeats
 * one statement per row: building a Drizzle query costs tens of
 * microseconds. `query` marks each varying value with `sql.placeholder`.
 */
export const statement = (query: { toSQL(): Statement }) => {
    const { sql, params } = query.toSQL();
    return (values: Record<string, unknown>): Statement => ({
        sql,
        params: fillPlaceholders(params, values),
    });
};

export type Db = ReturnType<typeof make>['db'];

/**
 * `column IN (...ids)` with the IDs bound as one JSON array: D1 allows at
 * most 100 bound parameters per statement. One ID becomes `column = ?`,
 * which the planner reads as a primary-key lookup; the JSON form can make
 * it start from another table.
 */
export const inIds = (column: Column, ids: readonly number[]): SQL =>
    ids.length === 1
        ? sql`${column} = ${ids[0]}`
        : sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

/** A bound value as a select field, for `insertRow`. */
export const value = <T>(bound: T) => sql<T>`${bound}`;
export const NULL = sql`NULL`;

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
