import { type Column, fillPlaceholders, is, SQL, sql } from 'drizzle-orm';
import type { BatchItem, BatchResponse } from 'drizzle-orm/batch';
import { drizzle } from 'drizzle-orm/d1';
import { Context, Effect, Layer } from 'effect';

import { StorageError } from '../errors';

/** The D1 database, or a session on it that may read from replicas. */
type D1Client = D1Database | D1DatabaseSession;

const make = (d1: D1Client) => {
    // Drizzle types its client as D1Database but only calls prepare and
    // batch, which a session has too.
    const db = drizzle(d1 as D1Database, { casing: 'snake_case' });
    const attempt = <A>(evaluate: () => PromiseLike<A>) =>
        Effect.tryPromise({
            try: evaluate,
            catch: (cause) => new StorageError({ cause }),
        });

    const executePrepared = (
        queries: readonly Prepared<unknown>[],
        values: Record<string, unknown>,
    ) =>
        attempt(() =>
            d1.batch(
                queries.map((prepared) => {
                    const { sql, params } = prepared.getQuery();
                    return d1
                        .prepare(sql)
                        .bind(...fillPlaceholders(params, values));
                }),
            ),
        ).pipe(
            Effect.map((results) =>
                results.map((result, index) =>
                    queries[index]?.mapResult(result, true),
                ),
            ),
        );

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
         * Runs prepared queries in one D1 batch, each bound to `values`,
         * and returns their results.
         */
        executeBatch: <const T extends readonly Prepared<unknown>[]>(
            queries: T,
            values: Record<string, unknown>,
        ) =>
            executePrepared(queries, values) as Effect.Effect<
                { -readonly [K in keyof T]: ResultOf<T[K]> },
                StorageError
            >,
        /**
         * Runs `statements`, then `last`, in one D1 batch, each bound to
         * `values`, and returns the result of `last`.
         */
        executeBatchThen: <A>(
            statements: readonly Prepared<unknown>[],
            last: Prepared<A>,
            values: Record<string, unknown>,
        ) =>
            executePrepared([...statements, last], values).pipe(
                Effect.map((results) => results.at(-1) as A),
            ),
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

/** A query built with Drizzle's `.prepare()`. */
export interface Prepared<A> {
    getQuery(): Statement;
    mapResult(response: unknown, isFromBatch?: boolean): unknown;
    execute(values?: Record<string, unknown>): Promise<A>;
}
type ResultOf<Q> = Q extends Prepared<infer A> ? A : never;

/**
 * Prepares a query once per shape and returns it on later calls. Building
 * a Drizzle query and its SQL costs about 200 microseconds, about what D1
 * takes to run a page of entries, so a hot query is prepared once per
 * shape, with `sql.placeholder` for each value, and bound on each call.
 */
export const preparedByShape = <A>() => {
    const prepared = new Map<string, A>();
    return (shape: string, prepare: () => A): A => {
        let query = prepared.get(shape);
        if (query === undefined) {
            query = prepare();
            prepared.set(shape, query);
        }
        return query;
    };
};

export interface Statement {
    readonly sql: string;
    readonly params: unknown[];
}

/**
 * Builds a query's SQL once and binds it per call, for a batch that repeats
 * one statement per row: building a Drizzle query and its SQL costs about
 * 200 microseconds. `query` marks each varying value with `sql.placeholder`.
 */
export const statement = (query: { toSQL(): Statement }) => {
    const { sql, params } = query.toSQL();
    return (values: Record<string, unknown>): Statement => ({
        sql,
        params: fillPlaceholders(params, values),
    });
};

export type Db = ReturnType<typeof make>['db'];

const idsIn = (column: Column, many: boolean, ids: unknown) =>
    many
        ? sql`${column} IN (SELECT value FROM json_each(${ids}))`
        : sql`${column} = ${ids}`;

/**
 * `column IN (...ids)` with the IDs bound as one JSON array: D1 allows at
 * most 100 bound parameters per statement. One ID becomes `column = ?`,
 * which the planner reads as a primary-key lookup; the JSON form can make
 * it start from another table.
 */
export const inIds = (column: Column, ids: readonly number[]): SQL =>
    idsIn(column, ids.length !== 1, idsValue(ids));

/**
 * `inIds` for a prepared query: `many` picks the form, and the `ids`
 * placeholder takes `idsValue(ids)`.
 */
export const inIdsPlaceholder = (column: Column, many: boolean): SQL =>
    idsIn(column, many, sql.placeholder('ids'));
export const idsValue = (ids: readonly number[]) =>
    ids.length === 1 ? ids[0] : JSON.stringify(ids);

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
    static readonly layer = (d1: D1Client) =>
        Layer.sync(Database, () => make(d1));
}
