import { env } from 'cloudflare:workers';
import { Effect } from 'effect';

interface Statement {
    readonly sql: string;
    readonly bindings?: readonly unknown[];
}

const prepare = ({ sql, bindings = [] }: Statement) =>
    env.DB.prepare(sql).bind(...bindings);

/** Raw SQL against the test database, for setup and checks in tests. */
export const d1 = {
    first: <T = Record<string, unknown>>(
        statement: Statement,
        column?: string,
    ): Effect.Effect<T | null> =>
        Effect.promise(() =>
            column === undefined
                ? prepare(statement).first<T>()
                : prepare(statement).first<T>(column),
        ),
    all: <T = Record<string, unknown>>(statement: Statement) =>
        Effect.promise(() => prepare(statement).all<T>()),
    run: (statement: Statement) =>
        Effect.promise(() => prepare(statement).run()),
    batch: <T = unknown>(statements: readonly Statement[]) =>
        Effect.promise(() => env.DB.batch<T>(statements.map(prepare))),
};
