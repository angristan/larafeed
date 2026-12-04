import { readdir, readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const migrationsDirectory = fileURLToPath(
    new URL('../../migrations', import.meta.url),
);

const field = (row: unknown, name: string): unknown =>
    typeof row === 'object' && row !== null
        ? Reflect.get(row, name)
        : undefined;

describe('D1 migration upgrades', () => {
    it('reconciles duplicate active refresh jobs, then deletes jobs for the workflows', async () => {
        const database = new DatabaseSync(':memory:');
        try {
            database.exec('PRAGMA foreign_keys = ON');
            const migrations = (await readdir(migrationsDirectory))
                .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
                .toSorted();

            for (const migration of migrations.filter(
                (name) => name < '0013_terminal_job_retention.sql',
            )) {
                database.exec(
                    await readFile(
                        new URL(
                            `../../migrations/${migration}`,
                            import.meta.url,
                        ),
                        'utf8',
                    ),
                );
            }

            database.exec(`
                INSERT INTO jobs (
                    id, operation_id, kind, state, payload_json, max_attempts,
                    available_at, created_at, updated_at
                ) VALUES
                    (101, 'refresh:pending', 'feed_refresh', 'pending',
                     '{"feedId":1,"trigger":"scheduled"}', 8, 100, 100, 100),
                    (102, 'refresh:queued', 'feed_refresh', 'queued',
                     '{"feedId":1,"trigger":"scheduled"}', 8, 90, 90, 90);
                INSERT INTO outbox_messages (
                    id, job_id, topic, payload_json, state, available_at,
                    created_at, updated_at
                ) VALUES (
                    201, 101, 'feed_refresh',
                    '{"operationId":"refresh:pending"}', 'pending',
                    100, 100, 100
                );
            `);

            const workflowMigration = '0033_feed_refresh_workflow.sql';
            const apply = async (name: string) =>
                database.exec(
                    await readFile(
                        new URL(`../../migrations/${name}`, import.meta.url),
                        'utf8',
                    ),
                );
            for (const migration of migrations.filter(
                (name) =>
                    name >= '0013_terminal_job_retention.sql' &&
                    name < workflowMigration,
            )) {
                await apply(migration);
            }

            const active = database
                .prepare(`SELECT COUNT(*) AS count FROM jobs
                    WHERE kind = 'feed_refresh'
                      AND state IN ('pending', 'queued', 'running', 'failed')
                      AND CAST(json_extract(payload_json, '$.feedId') AS INTEGER) = 1`)
                .get();
            const canceled = database
                .prepare('SELECT state FROM jobs WHERE id = 101')
                .get();
            const outbox = database
                .prepare('SELECT state FROM outbox_messages WHERE job_id = 101')
                .get();

            expect(field(active, 'count')).toBe(1);
            expect(field(canceled, 'state')).toBe('canceled');
            expect(field(outbox, 'state')).toBe('dead_lettered');
            expect(() =>
                database.exec(`INSERT INTO jobs (
                    id, operation_id, kind, state, payload_json, max_attempts,
                    available_at, created_at, updated_at
                ) VALUES (
                    103, 'refresh:third', 'feed_refresh', 'pending',
                    '{"feedId":1,"trigger":"manual"}', 8, 110, 110, 110
                )`),
            ).toThrow('UNIQUE constraint failed');

            database.exec(`INSERT INTO jobs (
                id, operation_id, kind, state, payload_json, max_attempts,
                available_at, created_at, updated_at
            ) VALUES (
                104, 'favicon:pending', 'favicon_refresh', 'pending',
                '{"feedId":1}', 6, 120, 120, 120
            );
            INSERT INTO outbox_messages (
                id, job_id, topic, payload_json, state, available_at,
                created_at, updated_at
            ) VALUES (
                204, 104, 'favicon-refresh', '{"operationId":"favicon:pending"}',
                'pending', 120, 120, 120
            )`);
            const jobIds = () =>
                database
                    .prepare('SELECT id FROM jobs ORDER BY id')
                    .all()
                    .map((row) => field(row, 'id'));
            const faviconMigration = '0034_favicon_refresh_workflow.sql';
            await apply(workflowMigration);
            // Feed refresh jobs are gone; the favicon job stays.
            expect(jobIds()).toEqual([104]);
            await apply(faviconMigration);
            expect(jobIds()).toEqual([]);
            expect(
                field(
                    database
                        .prepare(
                            'SELECT COUNT(*) AS count FROM outbox_messages',
                        )
                        .get(),
                    'count',
                ),
            ).toBe(0);
            expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual(
                [],
            );
        } finally {
            database.close();
        }
    });

    it('backfills the entry counters of existing feeds and subscriptions', async () => {
        const database = new DatabaseSync(':memory:');
        try {
            database.exec('PRAGMA foreign_keys = ON');
            const migrations = (await readdir(migrationsDirectory))
                .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
                .toSorted();
            const apply = async (name: string) =>
                database.exec(
                    await readFile(
                        new URL(`../../migrations/${name}`, import.meta.url),
                        'utf8',
                    ),
                );
            for (const migration of migrations.filter(
                (name) => name < '0029_entry_counters.sql',
            )) {
                await apply(migration);
            }

            database.exec(`
                INSERT INTO users (
                    id, webauthn_user_handle, username, email, display_name,
                    created_at, updated_at
                ) VALUES (1, randomblob(32), 'u', 'u@example.test', 'U', 0, 0);
                INSERT INTO subscription_categories (id, user_id, name, created_at, updated_at)
                VALUES (1, 1, 'News', 0, 0);
                INSERT INTO feeds (id, name, feed_url, next_refresh_at, created_at, updated_at)
                VALUES (1, 'One', 'https://one.example.test/', 0, 0, 0),
                       (2, 'Two', 'https://two.example.test/', 0, 0, 0);
                INSERT INTO entries (
                    id, feed_id, deduplication_key, title, published_at,
                    content_status, created_at, updated_at
                ) VALUES
                    (10, 1, randomblob(32), 'a', 0, 'empty', 0, 0),
                    (11, 1, randomblob(32), 'b', 0, 'empty', 0, 0),
                    (12, 1, randomblob(32), 'c', 0, 'empty', 0, 0),
                    (13, 2, randomblob(32), 'd', 0, 'empty', 0, 0);
                INSERT INTO feed_subscriptions (
                    user_id, feed_id, category_id, read_through_entry_id,
                    created_at, updated_at
                ) VALUES (1, 1, 1, 11, 0, 0), (1, 2, 1, NULL, 0, 0);
            `);

            for (const migration of migrations.filter(
                (name) => name >= '0029_entry_counters.sql',
            )) {
                await apply(migration);
            }

            expect(
                database
                    .prepare('SELECT id, entry_count FROM feeds ORDER BY id')
                    .all()
                    .map((row) => [
                        field(row, 'id'),
                        field(row, 'entry_count'),
                    ]),
            ).toEqual([
                [1, 3],
                [2, 1],
            ]);
            expect(
                database
                    .prepare(
                        'SELECT feed_id, read_through_count FROM feed_subscriptions ORDER BY feed_id',
                    )
                    .all()
                    .map((row) => [
                        field(row, 'feed_id'),
                        field(row, 'read_through_count'),
                    ]),
            ).toEqual([
                [1, 2],
                [2, 0],
            ]);
        } finally {
            database.close();
        }
    });

    it('drops the job tables and keeps the rows that pointed at them', async () => {
        const database = new DatabaseSync(':memory:');
        try {
            database.exec('PRAGMA foreign_keys = ON');
            const migrations = (await readdir(migrationsDirectory))
                .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
                .toSorted();
            const apply = async (name: string) =>
                database.exec(
                    await readFile(
                        new URL(`../../migrations/${name}`, import.meta.url),
                        'utf8',
                    ),
                );
            const dropMigration = '0035_drop_jobs.sql';
            for (const migration of migrations.filter(
                (name) => name < dropMigration,
            )) {
                await apply(migration);
            }

            database.exec(`
                INSERT INTO users (
                    id, webauthn_user_handle, username, email, display_name,
                    created_at, updated_at
                ) VALUES (1, randomblob(32), 'u', 'u@example.test', 'U', 0, 0);
                INSERT INTO subscription_categories (id, user_id, name, created_at, updated_at)
                VALUES (1, 1, 'News', 0, 0);
                INSERT INTO feeds (id, name, feed_url, next_refresh_at, created_at, updated_at)
                VALUES (1, 'One', 'https://one.example.test/', 0, 0, 0);
                INSERT INTO entries (
                    id, feed_id, deduplication_key, title, published_at,
                    content_status, created_at, updated_at
                ) VALUES (10, 1, randomblob(32), 'a', 0, 'empty', 0, 0);
                INSERT INTO feed_refreshes (
                    id, feed_id, refreshed_at, was_successful, was_not_modified,
                    http_status, entries_seen, entries_created, entries_updated,
                    duration_ms, error_class, error_message, created_at
                ) VALUES (20, 1, 5, 1, 1, 304, 3, 2, 1, 40, 'E', 'msg', 6);
                INSERT INTO entry_summaries (
                    id, entry_id, requested_by_user_id, content_hash, model,
                    prompt_version, summary_html, created_at, updated_at
                ) VALUES (30, 10, 1, zeroblob(32), 'model', 'v1', '<p>s</p>', 7, 8);
                INSERT INTO opml_imports (
                    id, user_id, state, total_items, created_at, updated_at
                ) VALUES (40, 1, 'pending', 1, 0, 0);
                INSERT INTO opml_import_items (
                    id, import_id, user_id, position, operation_id, title,
                    custom_title, feed_url, normalized_feed_url, site_url,
                    category_path_json, state, attempt_count, max_attempts,
                    feed_id, category_id, error_class, error_message,
                    started_at, completed_at, created_at, updated_at
                ) VALUES (
                    41, 40, 1, 0, 'op', 'Title', 'Custom', 'https://one.example.test/',
                    'https://one.example.test/', 'https://one.example.test',
                    '["News"]', 'failed', 2, 5, 1, 1, 'E', 'msg', 3, NULL, 1, 4
                );
            `);
            const rows = (table: string) =>
                database.prepare(`SELECT * FROM ${table} ORDER BY id`).all();
            const before = {
                refreshes: rows('feed_refreshes'),
                summaries: rows('entry_summaries'),
                items: rows('opml_import_items'),
            };
            const withoutJobId = (list: unknown[]) =>
                list.map((row) => {
                    const { job_id: _, ...rest } = row as Record<
                        string,
                        unknown
                    >;
                    return rest;
                });

            await apply(dropMigration);

            expect(rows('feed_refreshes')).toEqual(
                withoutJobId(before.refreshes),
            );
            expect(rows('entry_summaries')).toEqual(
                withoutJobId(before.summaries),
            );
            expect(rows('opml_import_items')).toEqual(
                withoutJobId(before.items),
            );
            expect(
                database
                    .prepare(
                        `SELECT name FROM sqlite_master
                        WHERE name IN ('jobs', 'outbox_messages')`,
                    )
                    .all(),
            ).toEqual([]);
            expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual(
                [],
            );
            // The rebuilt tables keep their foreign keys.
            database.exec('DELETE FROM opml_imports WHERE id = 40');
            database.exec('DELETE FROM feeds WHERE id = 1');
            expect(
                ['feed_refreshes', 'entry_summaries', 'opml_import_items'].map(
                    (table) => rows(table).length,
                ),
            ).toEqual([0, 0, 0]);
        } finally {
            database.close();
        }
    });

    it('rebuilds OPML items without the job-era attempt columns', async () => {
        const database = new DatabaseSync(':memory:');
        try {
            database.exec('PRAGMA foreign_keys = ON');
            const migrations = (await readdir(migrationsDirectory))
                .filter((name) => /^\d{4}_.+\.sql$/u.test(name))
                .toSorted();
            const apply = async (name: string) =>
                database.exec(
                    await readFile(
                        new URL(`../../migrations/${name}`, import.meta.url),
                        'utf8',
                    ),
                );
            const firstMigration = '0036_opml_item_attempts.sql';
            for (const migration of migrations.filter(
                (name) => name < firstMigration,
            )) {
                await apply(migration);
            }

            database.exec(`
                INSERT INTO users (
                    id, webauthn_user_handle, username, email, display_name,
                    created_at, updated_at
                ) VALUES (1, randomblob(32), 'u', 'u@example.test', 'U', 0, 0);
                INSERT INTO subscription_categories (id, user_id, name, created_at, updated_at)
                VALUES (1, 1, 'News', 0, 0);
                INSERT INTO feeds (id, name, feed_url, next_refresh_at, created_at, updated_at)
                VALUES (1, 'One', 'https://one.example.test/', 0, 0, 0);
                INSERT INTO opml_imports (
                    id, user_id, state, total_items, created_at, updated_at
                ) VALUES (40, 1, 'processing', 2, 0, 0);
                INSERT INTO opml_import_items (
                    id, import_id, user_id, position, operation_id, title,
                    custom_title, feed_url, normalized_feed_url, site_url,
                    category_path_json, state, attempt_count, max_attempts,
                    feed_id, category_id, error_class, error_message,
                    started_at, completed_at, created_at, updated_at
                ) VALUES
                    (41, 40, 1, 0, 'op-1', 'Title', 'Custom',
                     'https://one.example.test/', 'https://one.example.test/',
                     'https://one.example.test', '["News"]', 'failed', 5, 5,
                     1, 1, 'E', 'msg', 3, 9, 1, 9),
                    (42, 40, 1, 1, 'op-2', NULL, NULL,
                     'https://two.example.test/', 'https://two.example.test/',
                     NULL, '[]', 'queued', 0, 5,
                     NULL, NULL, NULL, NULL, NULL, NULL, 1, 1);
            `);
            const items = () =>
                database
                    .prepare('SELECT * FROM opml_import_items ORDER BY id')
                    .all()
                    .map((row) => {
                        const { max_attempts: _, ...rest } = row as Record<
                            string,
                            unknown
                        >;
                        return rest;
                    });
            const before = items();

            for (const migration of migrations.filter(
                (name) => name >= firstMigration,
            )) {
                await apply(migration);
            }

            // Every row survives; a queued item waits as pending.
            expect(items()).toEqual([
                before[0],
                { ...before[1], state: 'pending' },
            ]);
            expect(() =>
                database.exec(
                    "UPDATE opml_import_items SET state = 'queued' WHERE id = 42",
                ),
            ).toThrow('CHECK constraint failed');
            // A replayed Workflow step may start an item past the old cap.
            database.exec(
                'UPDATE opml_import_items SET attempt_count = 6 WHERE id = 41',
            );
            expect(database.prepare('PRAGMA foreign_key_check').all()).toEqual(
                [],
            );
            database.exec('DELETE FROM opml_imports WHERE id = 40');
            expect(items()).toEqual([]);
            expect(
                database
                    .prepare(
                        `SELECT name FROM sqlite_master
                        WHERE tbl_name = 'opml_import_items' AND type = 'index'
                          AND name NOT LIKE 'sqlite_autoindex%'
                        ORDER BY name`,
                    )
                    .all()
                    .map((row) => field(row, 'name')),
            ).toEqual([
                'opml_import_items_progress',
                'opml_import_items_retry',
            ]);
            expect(
                database
                    .prepare('PRAGMA table_info(opml_import_items)')
                    .all()
                    .map((row) => field(row, 'name')),
            ).not.toContain('max_attempts');
        } finally {
            database.close();
        }
    });
});
