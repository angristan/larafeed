/**
 * A D1 binding that adds up the rows each statement reads. Drizzle reads
 * selects with `raw()`, which has no metadata, so the wrapper answers
 * `raw()` from `all()`, as Drizzle's own D1 batch does: each statement
 * still runs once. Like that batch, it needs distinct column names.
 */
export const measuredD1 = (inner: D1Database) => {
    let rowsRead = 0;
    const originals = new WeakMap<object, D1PreparedStatement>();
    const count = <T extends D1Result<unknown>>(result: T): T => {
        rowsRead += result.meta.rows_read;
        return result;
    };
    const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
        const wrapped = {
            bind: (...values: unknown[]) => wrap(statement.bind(...values)),
            all: () => statement.all().then(count),
            run: () => statement.run().then(count),
            first: (column?: string) =>
                statement
                    .all<Record<string, unknown>>()
                    .then(count)
                    .then(({ results }) => {
                        const row = results[0] ?? null;
                        return column === undefined
                            ? row
                            : (row?.[column] ?? null);
                    }),
            raw: () =>
                statement
                    .all<Record<string, unknown>>()
                    .then(count)
                    .then(({ results }) => results.map(Object.values)),
        } as unknown as D1PreparedStatement;
        originals.set(wrapped, statement);
        return wrapped;
    };
    const d1: D1Database = {
        prepare: (query: string) => wrap(inner.prepare(query)),
        batch: (statements: D1PreparedStatement[]) =>
            inner
                .batch(
                    statements.map(
                        (statement) => originals.get(statement) ?? statement,
                    ),
                )
                .then((results) => results.map(count)),
    } as unknown as D1Database;
    return {
        d1,
        take: () => {
            const value = rowsRead;
            rowsRead = 0;
            return value;
        },
    };
};
