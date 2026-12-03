import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { Database } from '../db/database';
import { Compat, MAX_GOOGLE_CONTENT_ITEMS } from './repository';

/** Compat on a D1 stub that records each statement and returns no rows. */
const recordingCompat = () => {
    const statements: { sql: string; params: unknown[] }[] = [];
    const d1 = {
        prepare: (sql: string) => ({
            bind: (...params: unknown[]) => {
                statements.push({ sql, params });
                return {
                    raw: () => Promise.resolve([]),
                    all: () => Promise.resolve({ results: [] }),
                };
            },
        }),
    } as unknown as D1Database;
    const compat = Effect.runSync(
        Compat.make.pipe(Effect.provide(Database.layer(d1))),
    );
    return { compat, statements };
};

describe('compatibility query bounds', () => {
    it('keeps full Google content batches within D1 binding limits', async () => {
        const { compat, statements } = recordingCompat();
        const ids = Array.from(
            { length: MAX_GOOGLE_CONTENT_ITEMS },
            (_, index) => index + 1,
        );

        await Effect.runPromise(compat.findEntries(1, ids));

        expect(statements).toHaveLength(1);
        expect(statements[0]?.params).toHaveLength(2);
    });

    it('limits metadata and ID reads without joining article content', async () => {
        const { compat, statements } = recordingCompat();

        await Effect.runPromise(compat.listCategories(1));
        await Effect.runPromise(compat.listSubscriptions(1));
        await Effect.runPromise(compat.listItemIds(1, 'unread', 99_999));

        expect(statements).toHaveLength(3);
        for (const statement of statements) {
            expect(statement.sql).toContain('limit ?');
        }
        const idStatement = statements[2];
        expect(idStatement?.params.at(-1)).toBe(10_000);
        expect(idStatement?.sql).not.toContain('entry_contents');
        expect(idStatement?.sql).not.toContain('content_html');
        expect(idStatement?.sql).toMatch(/^select "entries"."id" from/u);
    });
});
