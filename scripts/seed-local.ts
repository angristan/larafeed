#!/usr/bin/env bun
/*
 * Fills the LOCAL D1 database with realistic reader data for development.
 *
 *   bun run db:seed:local [--user <username>] [--persist-to <dir>]
 *                         [--fetch http://localhost:5173]
 *
 * It resets the target user's reader data first (subscriptions,
 * categories, entries of feeds only they follow, interactions, charts,
 * refresh history, app tokens, MCP connections, OPML imports), then
 * inserts the seed. Users, passkeys, sessions, access links, and security
 * events are left alone, so the account keeps working. Running it twice
 * gives the same data, re-anchored to the current time.
 *
 * With --fetch, it then runs the dev server's refresh cron until every
 * real feed was fetched once (see scripts/seed/fetch.ts).
 *
 * Content lives in scripts/seed/data.ts, rows are built by
 * scripts/seed/plan.ts, and SQL is written by scripts/seed/sql.ts.
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { localResources } from './cloudflare-resources';
import {
    backdateRealFeedsSql,
    isFailed,
    parseFetchOrigin,
    parseRealFeedStatus,
    pendingFeedUrls,
    type RealFeedStatus,
    realFeedStatusSql,
    scheduledUrl,
} from './seed/fetch';
import { buildSeedPlan, MINUTE } from './seed/plan';
import { seedSqlFile } from './seed/sql';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const WRANGLER = join(ROOT, 'node_modules', '.bin', 'wrangler');

export interface SeedOptions {
    readonly user: string | undefined;
    readonly persistTo: string | undefined;
    /** Loopback dev server origin to run the refresh cron on. */
    readonly fetch: string | undefined;
}

/** Parses arguments and refuses anything that could reach a remote D1. */
export const parseSeedOptions = (
    argv: readonly string[],
    env: Readonly<Record<string, string | undefined>>,
): SeedOptions => {
    const remote = argv.find((arg) =>
        /^--(remote|preview|env)(=|$)|^-e$/u.test(arg),
    );
    if (remote !== undefined) {
        throw new Error(
            `${remote} is not allowed: this seed only writes the local D1 database.`,
        );
    }
    if (env.CLOUDFLARE_ENV !== undefined && env.CLOUDFLARE_ENV !== '') {
        throw new Error(
            `CLOUDFLARE_ENV=${env.CLOUDFLARE_ENV} is set: unset it, this seed only writes the local D1 database.`,
        );
    }
    const { values } = parseArgs({
        args: [...argv],
        options: {
            user: { type: 'string' },
            'persist-to': { type: 'string' },
            fetch: { type: 'string' },
        },
        strict: true,
        allowPositionals: false,
    });
    return {
        user: values.user,
        persistTo: values['persist-to'],
        fetch:
            values.fetch === undefined
                ? undefined
                : parseFetchOrigin(values.fetch),
    };
};

const wrangler = (args: readonly string[], options: SeedOptions): string => {
    const env: Record<string, string | undefined> = {
        ...process.env,
        CLOUDFLARE_LOAD_DEV_VARS_FROM_DOT_ENV: 'false',
    };
    delete env.CLOUDFLARE_ENV;
    // cf d1 query --local does not support SQL file imports. Give Wrangler
    // only the local bindings, never the active deployment configuration.
    const directory = mkdtempSync(join(tmpdir(), 'larafeed-local-'));
    const config = join(directory, 'wrangler.json');
    writeFileSync(
        config,
        JSON.stringify({
            name: 'larafeed-template',
            compatibility_date: '2026-07-18',
            d1_databases: [
                {
                    binding: 'DB',
                    database_name: 'larafeed-template',
                    database_id: localResources.database,
                },
            ],
            kv_namespaces: [{ binding: 'OAUTH_KV', id: localResources.oauth }],
        }),
    );
    try {
        const result = spawnSync(
            WRANGLER,
            [
                ...args,
                '--local',
                '--config',
                config,
                '--persist-to',
                options.persistTo ?? join(ROOT, '.cloudflare', 'state'),
            ],
            {
                cwd: ROOT,
                env: env as NodeJS.ProcessEnv,
                encoding: 'utf8',
                maxBuffer: 64 * 1024 * 1024,
            },
        );
        if (result.error !== undefined) throw result.error;
        if (result.status !== 0) {
            throw new Error(
                `wrangler ${args.slice(0, 3).join(' ')} failed:\n${result.stderr}${result.stdout}`,
            );
        }
        return result.stdout;
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
};

interface QueryResult {
    readonly results: readonly Record<string, unknown>[];
}

const query = (sql: string, options: SeedOptions): QueryResult[] => {
    let output: string;
    try {
        output = wrangler(
            ['d1', 'execute', 'DB', '--json', '--command', sql],
            options,
        );
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes('no such table')) {
            throw new Error(
                'The local D1 database has no schema. Run `bun run d1:migrate:local` first.',
            );
        }
        throw error;
    }
    return JSON.parse(output) as QueryResult[];
};

interface Target {
    readonly user: { readonly id: number; readonly username: string };
    readonly feedIdBase: number;
    readonly entryIdBase: number;
}

const ENROLL_HINT = `Enroll a user first: start \`bun run dev\`, then run
  bun run auth:access-link -- --url http://localhost:5173/api/auth/operator/access-link \\
    --mode initial-admin --username admin --email admin@example.com --display-name Admin
and register a passkey with the printed link (see docs/deployment.md).`;

const findTarget = (options: SeedOptions): Target => {
    const [users, feedSequence, entrySequence] = query(
        `SELECT id, username FROM users ORDER BY id;
         SELECT next_id FROM feed_id_sequence;
         SELECT next_id FROM entry_id_sequence;`,
        options,
    );
    const rows = (users?.results ?? []).map((row) => ({
        id: Number(row.id),
        username: String(row.username),
    }));
    if (rows.length === 0) {
        throw new Error(`The local D1 database has no user.\n${ENROLL_HINT}`);
    }
    let user: (typeof rows)[number] | undefined;
    if (options.user !== undefined) {
        const wanted = options.user.toLowerCase();
        user = rows.find((row) => row.username.toLowerCase() === wanted);
        if (user === undefined) {
            throw new Error(
                `No local user named "${options.user}". Users: ${rows.map((row) => row.username).join(', ')}.`,
            );
        }
    } else if (rows.length > 1) {
        throw new Error(
            `The local D1 database has ${rows.length} users (${rows.map((row) => row.username).join(', ')}). Choose one with --user <username>.`,
        );
    } else {
        user = rows[0];
    }
    const next = (result: QueryResult | undefined, name: string): number => {
        const value = Number(result?.results[0]?.next_id);
        if (!Number.isSafeInteger(value) || value < 1) {
            throw new Error(`Could not read ${name}.next_id`);
        }
        return value;
    };
    if (user === undefined) throw new Error('No target user');
    return {
        user,
        feedIdBase: next(feedSequence, 'feed_id_sequence'),
        entryIdBase: next(entrySequence, 'entry_id_sequence'),
    };
};

/** Cron runs before --fetch gives up. Each run queues REFRESH_DUE_LIMIT feeds. */
const MAX_CRON_RUNS = 30;
const CRON_PAUSE_MS = 5_000;

const sleep = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms));

const readRealFeeds = (
    feedUrls: readonly string[],
    options: SeedOptions,
): RealFeedStatus[] =>
    parseRealFeedStatus(
        query(realFeedStatusSql(feedUrls), options)[0]?.results ?? [],
    );

const runCron = async (origin: string): Promise<void> => {
    let response: Response;
    try {
        response = await fetch(scheduledUrl(origin));
    } catch {
        throw new Error(
            `Could not reach ${origin}. Start the dev server first (bun run dev).`,
        );
    }
    await response.body?.cancel();
    if (!response.ok) {
        throw new Error(
            `${scheduledUrl(origin)} answered HTTP ${response.status}.`,
        );
    }
};

/**
 * Runs the dev server's refresh cron until no real feed is still due, then
 * prints which real feeds have entries and which failed.
 */
const fetchRealFeeds = async (
    origin: string,
    feedUrls: readonly string[],
    options: SeedOptions,
): Promise<void> => {
    console.log(
        `\nFetching ${feedUrls.length} real feeds through ${origin} (at most ${MAX_CRON_RUNS} cron runs)...`,
    );
    let statuses = readRealFeeds(feedUrls, options);
    let pending = pendingFeedUrls(feedUrls, statuses, Date.now());
    let runs = 0;
    while (pending.length > 0 && runs < MAX_CRON_RUNS) {
        await runCron(origin);
        runs += 1;
        await sleep(CRON_PAUSE_MS);
        statuses = readRealFeeds(feedUrls, options);
        pending = pendingFeedUrls(feedUrls, statuses, Date.now());
        console.log(
            `  cron run ${runs}: ${feedUrls.length - pending.length} of ${feedUrls.length} real feeds tried`,
        );
    }

    // Spread the first fetch over the days the posts came out, so the
    // charts do not show one tall bar for today.
    query(backdateRealFeedsSql(feedUrls, Date.now()), options);

    const withEntries = statuses.filter((status) => status.entries > 0);
    const total = withEntries.reduce((sum, status) => sum + status.entries, 0);
    const failed = statuses.filter(isFailed);
    console.log(
        `${withEntries.length} of ${feedUrls.length} real feeds have entries (${total} entries).`,
    );
    if (failed.length > 0) {
        console.log('Failed:');
        for (const status of failed) {
            console.log(
                `  ${status.feedUrl}: ${status.lastErrorClass ?? 'error'}${status.lastErrorMessage === null ? '' : ` (${status.lastErrorMessage})`}`,
            );
        }
    }
    if (pending.length > 0) {
        console.log(`Still due after ${runs} cron runs:
${pending.map((url) => `  ${url}`).join('\n')}
Check that the dev server reads the same local state as this script
(--persist-to) and that its queue consumers run.`);
        process.exitCode = 1;
    }
};

const main = async (): Promise<void> => {
    const options = parseSeedOptions(process.argv.slice(2), process.env);
    const target = findTarget(options);
    // Whole minutes keep the output stable within a minute.
    const anchor = Math.floor(Date.now() / MINUTE) * MINUTE;
    const plan = buildSeedPlan({ anchor, ...target });

    const directory = mkdtempSync(join(tmpdir(), 'larafeed-seed-'));
    const file = join(directory, 'seed.sql');
    writeFileSync(file, seedSqlFile(plan));
    console.log(
        `Seeding local D1 for ${target.user.username} (user ${target.user.id})...`,
    );
    try {
        wrangler(['d1', 'execute', 'DB', '--file', file], options);
    } catch (error) {
        console.error(`The SQL file is kept at ${file}`);
        throw error;
    }
    rmSync(directory, { recursive: true, force: true });

    // The MCP settings page lists OAuth grants from OAUTH_KV, filtered by
    // their active mcp_connections row.
    wrangler(
        [
            'kv',
            'key',
            'put',
            plan.mcpGrant.key,
            plan.mcpGrant.value,
            '--binding',
            'OAUTH_KV',
        ],
        options,
    );

    const failing = plan.feeds.filter(
        (feed) => feed.consecutive_failures > 0 && feed.is_gone === 0,
    ).length;
    console.log(`Done.
  ${plan.feeds.length} feeds in ${plan.categories.length} categories (${failing} failing, ${plan.feeds.filter((feed) => feed.is_gone === 1).length} gone, ${plan.realFeedUrls.size} real feeds not fetched yet)
  ${plan.entries.length} entries, ${plan.interactions.length} interaction rows, ${plan.feedRefreshes.length} refresh history rows, ${plan.faviconAssets.length} SVG favicons
  App tokens (Google Reader and Fever clients, user ${target.user.username}):
${plan.appTokenSecrets.map(({ name, token }) => `    ${name}: ${token}`).join('\n')}`);

    const realFeedUrls = [...plan.realFeedUrls.values()];
    if (options.fetch !== undefined) {
        await fetchRealFeeds(options.fetch, realFeedUrls, options);
        return;
    }
    const rerun = [
        'bun run db:seed:local --',
        ...(options.user === undefined ? [] : ['--user', options.user]),
        ...(options.persistTo === undefined
            ? []
            : ['--persist-to', options.persistTo]),
        '--fetch http://localhost:5173',
    ].join(' ');
    console.log(`
Real feeds and their favicons are due now, but local dev does not run the
cron by itself. With \`bun run dev\` running, fetch every real feed with:
  ${rerun}
It seeds again, then runs the cron until each real feed was tried. Or run
the cron by hand; each run queues REFRESH_DUE_LIMIT (5) feeds and up to 20
favicons:
  curl '${scheduledUrl('http://localhost:5173')}'
Both need the local Queue names from .dev.vars.local.example; favicon
refresh also needs FAVICON_REFRESH_ENABLED and IMAGES_ENABLED.`);
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
    main().catch((error: unknown) => {
        console.error(error instanceof Error ? error.message : error);
        process.exit(1);
    });
}
