import { env } from 'cloudflare:workers';
import { getTableConfig, type SQLiteTable } from 'drizzle-orm/sqlite-core';
import { describe, expect, it } from 'vitest';

import * as schema from './index';

const snakeCase = (name: string) =>
    name.replace(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);

// The next migration drops job_id. Until then, the Worker must not name it:
// migrations run before the Worker upload.
const unusedColumns = new Set([
    'feed_refreshes.job_id',
    'entry_summaries.job_id',
    'opml_import_items.job_id',
]);

describe('Drizzle schema', () => {
    it('matches the columns the migrations create', async () => {
        for (const table of Object.values(schema) as SQLiteTable[]) {
            const config = getTableConfig(table);
            const { results } = await env.DB.prepare(
                `PRAGMA table_info(${config.name})`,
            ).all<{ name: string; notnull: number; pk: number }>();
            expect(
                config.columns
                    .map((column) => ({
                        name: snakeCase(column.name),
                        notNull: column.notNull,
                    }))
                    .toSorted((a, b) => a.name.localeCompare(b.name)),
                config.name,
            ).toEqual(
                results
                    .filter(
                        (column) =>
                            !unusedColumns.has(`${config.name}.${column.name}`),
                    )
                    .map((column) => ({
                        name: column.name,
                        // SQLite reports INTEGER PRIMARY KEY columns as
                        // nullable, but they never hold NULL.
                        notNull: column.notnull === 1 || column.pk > 0,
                    }))
                    .toSorted((a, b) => a.name.localeCompare(b.name)),
            );
        }
    });
});
