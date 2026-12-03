import { eq, isNull, lt, or, sql } from 'drizzle-orm';
import { Effect } from 'effect';

import { Database, type Statement } from '../db/database';
import { entries, entryContents } from '../db/schema';
import { htmlToText } from '../mcp/content';
import { recordCronResult } from '../observability';

/*
 * Keeps `entry_search` in step with `entries`, from the scheduled handler.
 *
 *   entries (new, or updated_at > search_indexed_at)
 *        │  read up to BATCH_SIZE, oldest ID first
 *        ▼
 *   HTML → plain text (HTMLRewriter)
 *        │
 *        ▼  one D1 batch (a transaction)
 *   delete old index rows → insert new rows → stamp search_indexed_at
 *
 * Feed refreshes bump `entries.updated_at` when the title, author, or content
 * changes, so stale entries show up in the same pending query. Deleting an
 * entry removes its index row through the `entries_delete_search` trigger.
 */

// About 200 entries of typical feed HTML is under 2 MB of text work and a
// few dozen D1 statements, well inside one cron invocation.
const BATCH_SIZE = 200;
// The index stores the first 100,000 characters of each article body.
const MAX_BODY_CHARS = 100_000;
// D1 allows at most 100 bound parameters per statement.
const INSERT_ROWS_PER_STATEMENT = 25; // 4 parameters per row
const STAMP_ROWS_PER_STATEMENT = 50; // 2 parameters per row
const DELETE_IDS_PER_STATEMENT = 100;

const chunks = <T>(items: readonly T[], size: number): T[][] => {
    const result: T[][] = [];
    for (let index = 0; index < items.length; index += size) {
        result.push(items.slice(index, index + size));
    }
    return result;
};

const placeholders = (count: number, group: string): string =>
    Array.from({ length: count }, () => group).join(', ');

/** Builds the statements that replace the index rows for a batch. */
export const indexStatements = (
    rows: readonly {
        readonly id: number;
        readonly title: string;
        readonly author: string;
        readonly body: string;
        readonly updatedAt: number;
    }[],
): Statement[] => [
    ...chunks(rows, DELETE_IDS_PER_STATEMENT).map((chunk) => ({
        sql: `DELETE FROM entry_search WHERE rowid IN (${placeholders(chunk.length, '?')})`,
        params: chunk.map((row) => row.id),
    })),
    ...chunks(rows, INSERT_ROWS_PER_STATEMENT).map((chunk) => ({
        // An entry deleted after the pending read has already lost its row
        // to the delete trigger. Skip it instead of indexing it again.
        sql: `INSERT INTO entry_search (rowid, title, author, body)
              SELECT v.column1, v.column2, v.column3, v.column4
              FROM (VALUES ${placeholders(chunk.length, '(?, ?, ?, ?)')}) v
              WHERE EXISTS (SELECT 1 FROM entries e WHERE e.id = v.column1)`,
        params: chunk.flatMap((row) => [
            row.id,
            row.title,
            row.author,
            row.body,
        ]),
    })),
    // Stamp with the updated_at that was read. If a refresh changed the
    // entry meanwhile, its newer updated_at keeps it pending for next run.
    ...chunks(rows, STAMP_ROWS_PER_STATEMENT).map((chunk) => ({
        sql: `UPDATE entries SET search_indexed_at = updated_at
              WHERE (id, updated_at) IN (VALUES ${placeholders(chunk.length, '(?, ?)')})`,
        params: chunk.flatMap((row) => [row.id, row.updatedAt]),
    })),
];

export interface SearchIndexRun {
    readonly indexed: number;
    /** True when the run filled a whole batch, so more may be pending. */
    readonly backlog: boolean;
}

export const runSearchIndexer = Effect.gen(function* () {
    const { db, query, runBatch } = yield* Database;
    const pending = yield* query(
        db
            .select({
                id: entries.id,
                title: entries.title,
                author: entries.author,
                updatedAt: entries.updatedAt,
                // HTML is longer than its text; read enough to fill the body.
                contentHtml: sql<
                    string | null
                >`substr(${entryContents.contentHtml}, 1, ${MAX_BODY_CHARS * 2})`,
            })
            .from(entries)
            .leftJoin(entryContents, eq(entryContents.entryId, entries.id))
            .where(
                or(
                    isNull(entries.searchIndexedAt),
                    lt(entries.searchIndexedAt, entries.updatedAt),
                ),
            )
            .orderBy(entries.id)
            .limit(BATCH_SIZE),
    );

    const rows = yield* Effect.forEach(
        pending,
        (entry) =>
            Effect.promise(() => htmlToText(entry.contentHtml ?? '')).pipe(
                Effect.map((text) => ({
                    id: entry.id,
                    title: entry.title,
                    author: entry.author ?? '',
                    body: text.slice(0, MAX_BODY_CHARS),
                    updatedAt: entry.updatedAt,
                })),
            ),
        { concurrency: 8 },
    );
    if (rows.length > 0) {
        yield* runBatch(indexStatements(rows));
    }

    return {
        indexed: rows.length,
        backlog: pending.length === BATCH_SIZE,
    } satisfies SearchIndexRun;
});

export const handleSearchIndexCron = (env: Env): Promise<SearchIndexRun> =>
    Effect.runPromise(
        runSearchIndexer.pipe(
            Effect.tap((run) =>
                Effect.sync(() =>
                    recordCronResult('search', {
                        'app.search.indexed': run.indexed,
                        'app.search.backlog': run.backlog,
                    }),
                ),
            ),
            Effect.provide(Database.layer(env.DB)),
        ),
    );
