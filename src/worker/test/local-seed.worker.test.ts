import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it } from 'vitest';

import {
    parseRealFeedStatus,
    pendingFeedUrls,
    realFeedStatusSql,
} from '../../../scripts/seed/fetch';
import { buildSeedPlan, DAY } from '../../../scripts/seed/plan';
import { seedStatements } from '../../../scripts/seed/sql';
import { createApp } from '../app';
import { AuthRepository } from '../auth/repository';
import { Charts } from '../charts/service';
import { makeD1 } from '../infrastructure/d1';
import { makeMcpRepository } from '../mcp/repository';
import { OpmlRepository } from '../opml/repository';
import { Reader } from '../reader/service';
import { toFtsQuery } from '../search/query';
import { SubscriptionRepository } from '../subscriptions/repository';
import { buildService } from './services';

/*
 * Runs the local development seed (scripts/seed-local.ts) against the
 * migrated schema and reads it back through the app's services, so a
 * schema change that breaks the seed fails here.
 */

const USER_ID = 7;
const ANCHOR = Date.UTC(2026, 6, 15, 9, 41);

const runSeed = async () => {
    const sequence = await env.DB.prepare(
        `SELECT (SELECT next_id FROM feed_id_sequence) AS feed,
                (SELECT next_id FROM entry_id_sequence) AS entry`,
    ).first<{ feed: number; entry: number }>();
    const plan = buildSeedPlan({
        anchor: ANCHOR,
        user: { id: USER_ID, username: 'dev' },
        feedIdBase: sequence?.feed ?? 1,
        entryIdBase: sequence?.entry ?? 1,
    });
    await env.DB.batch(
        seedStatements(plan).map((statement) => env.DB.prepare(statement)),
    );
    return plan;
};

const d1 = makeD1(env.DB);

describe('local development seed', () => {
    let plan: Awaited<ReturnType<typeof runSeed>>;

    beforeAll(async () => {
        await env.DB.prepare(
            `INSERT INTO users (id, webauthn_user_handle, username, email,
                display_name, created_at, updated_at)
             VALUES (?, randomblob(32), 'dev', 'dev@example.test', 'Dev', 0, 0)`,
        )
            .bind(USER_ID)
            .run();
        await runSeed();
        // The second run resets the first one.
        plan = await runSeed();
    });

    it('lists subscriptions with the seeded feed states', async () => {
        const { subscriptions } = await Effect.runPromise(
            buildService(SubscriptionRepository.make).listManagement(USER_ID),
        );
        expect(subscriptions).toHaveLength(plan.feeds.length);
        expect(subscriptions.filter((row) => row.isGone)).toHaveLength(1);
        expect(
            subscriptions.filter((row) => row.movedToUrl !== null),
        ).toHaveLength(1);
        expect(
            subscriptions.filter((row) => row.lastSuccessfulRefreshAt === null),
        ).toHaveLength(plan.realFeedUrls.size + 1);
    });

    it('leaves real feeds empty and due for --fetch', async () => {
        const realUrls = [...plan.realFeedUrls.values()];
        expect(realUrls.length).toBeGreaterThanOrEqual(20);
        const { results } = await env.DB.prepare(
            realFeedStatusSql(realUrls),
        ).all<Record<string, unknown>>();
        const statuses = parseRealFeedStatus(results);
        expect(statuses).toHaveLength(realUrls.length);
        for (const status of statuses) {
            expect(status.entries, status.feedUrl).toBe(0);
        }
        // --fetch keeps calling the cron while these are due.
        expect(pendingFeedUrls(realUrls, statuses, ANCHOR)).toEqual(realUrls);
        // The same feeds the refresh cron selects (jobs/repository.ts).
        const due = await env.DB.prepare(
            `SELECT feed_url FROM feeds WHERE next_refresh_at <= ?
             ORDER BY next_refresh_at, id`,
        )
            .bind(ANCHOR)
            .all<{ feed_url: string }>();
        expect(due.results.map((row) => row.feed_url)).toEqual(realUrls);
    });

    it('serves a favicon for every fabricated feed', async () => {
        const { subscriptions } = await Effect.runPromise(
            buildService(SubscriptionRepository.make).listManagement(USER_ID),
        );
        const realUrls = new Set(plan.realFeedUrls.values());
        const assets = new Map(
            plan.faviconAssets.map((asset) => [asset.hash, asset.svg]),
        );
        for (const subscription of subscriptions) {
            if (realUrls.has(subscription.feedUrl)) {
                expect(subscription.faviconUrl).toBeNull();
                continue;
            }
            const hash =
                /^\/api\/public\/favicons\/v1\/([a-f0-9]{64})\.png$/u.exec(
                    subscription.faviconUrl ?? '',
                )?.[1];
            expect(hash, subscription.feedName).toBeDefined();
            const response = await createApp().request(
                `https://larafeedcf.stanislas.cloud${subscription.faviconUrl}`,
                {},
                env,
            );
            expect(response.status, subscription.feedName).toBe(200);
            expect(response.headers.get('content-type')).toBe('image/svg+xml');
            expect(new Uint8Array(await response.arrayBuffer())).toEqual(
                assets.get(hash ?? ''),
            );
        }
        // The second run replaced the first run's rows instead of adding.
        const stored = await env.DB.prepare(
            'SELECT COUNT(*) AS count FROM favicon_svg_assets',
        ).first<{ count: number }>();
        expect(stored?.count).toBe(plan.faviconAssets.length);
    });

    it('counts and lists entries', async () => {
        const reader = buildService(Reader.make({ proxyImages: true }));
        const counts = await Effect.runPromise(reader.getCounts(USER_ID));
        const page = await Effect.runPromise(
            reader.listEntries(USER_ID, {
                scope: { type: 'all' },
                filter: 'unread',
                orderBy: 'published_at',
                cursor: null,
                pageSize: 20,
            }),
        );
        expect(page.entries).toHaveLength(20);
        expect(counts.unread).toBe(page.total);
        expect(counts.unread).toBeGreaterThan(50);
        expect(counts.starred).toBeGreaterThan(10);
        const search = await Effect.runPromise(
            reader.searchEntries(USER_ID, {
                match: toFtsQuery('sqlite'),
                scope: { type: 'all' },
                filter: 'all',
                limit: 10,
                offset: 0,
            }),
        );
        expect(search.results.length).toBeGreaterThan(0);
    });

    it('loads charts, OPML imports, app tokens, and MCP access', async () => {
        const charts = await Effect.runPromise(
            buildService(Charts.make).load({
                userId: USER_ID,
                startAt: ANCHOR - 90 * DAY,
                endAt: ANCHOR,
                scope: { type: 'all' },
            }),
        );
        expect(charts.refreshes.length).toBeGreaterThan(80);
        expect(charts.activity.length).toBeGreaterThan(30);

        const [opmlImport] = await Effect.runPromise(
            buildService(OpmlRepository.make).listImports(USER_ID),
        );
        expect(opmlImport?.state).toBe('completed');
        expect(opmlImport?.errors).toHaveLength(2);

        const tokens = await Effect.runPromise(
            buildService(AuthRepository.make).listAppTokens(USER_ID),
        );
        expect(tokens).toHaveLength(2);

        const mcp = makeMcpRepository(d1);
        expect((await Effect.runPromise(mcp.getAccess(USER_ID))).enabled).toBe(
            true,
        );
        expect(
            await Effect.runPromise(mcp.activeConnectionIds(USER_ID)),
        ).toEqual(new Set([plan.mcpConnection.id]));
    });
});
