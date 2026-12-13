import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { feedFaviconUrl } from '../../src/worker/favicons/assets';
import { sanitizeSvg } from '../../src/worker/favicons/svg';
import { parseSeedOptions } from '../seed-local';
import { FEEDS } from './data';
import {
    isFailed,
    parseFetchOrigin,
    pendingFeedUrls,
    type RealFeedStatus,
    scheduledUrl,
} from './fetch';
import {
    buildSeedPlan,
    DAY,
    dayStart,
    type SeedInput,
    type SeedPlan,
} from './plan';
import { seedBatches, seedStatements } from './sql';

const INPUT: SeedInput = {
    anchor: Date.UTC(2026, 6, 15, 9, 41),
    user: { id: 4242, username: 'dev' },
    feedIdBase: 101,
    entryIdBase: 5_001,
};

const plan = buildSeedPlan(INPUT);

/** Unread entries per feed, the slow way: every entry and its state. */
const referenceUnread = (seed: SeedPlan): Map<number, number> => {
    const interactions = new Map(
        seed.interactions.map((row) => [row.entry_id, row]),
    );
    const result = new Map<number, number>();
    for (const subscription of seed.subscriptions) {
        let unread = 0;
        for (const entry of seed.entries) {
            if (entry.feed_id !== subscription.feed_id) continue;
            const interaction = interactions.get(entry.id);
            if (interaction?.filtered_at != null) continue;
            const read =
                interaction?.read_override ??
                (subscription.read_through_entry_id !== null &&
                entry.id <= subscription.read_through_entry_id
                    ? 1
                    : 0);
            if (read === 0) unread += 1;
        }
        result.set(subscription.feed_id, unread);
    }
    return result;
};

/** Unread entries per feed from the counters, as reader/counts.ts does. */
const counterUnread = (seed: SeedPlan): Map<number, number> => {
    const result = new Map<number, number>();
    for (const subscription of seed.subscriptions) {
        const watermark = subscription.read_through_entry_id ?? 0;
        const entries = seed.entries.filter(
            (entry) => entry.feed_id === subscription.feed_id,
        );
        const readThroughCount = entries.filter(
            (entry) => entry.id <= watermark,
        ).length;
        let unread = entries.length - readThroughCount;
        for (const row of seed.interactions) {
            if (row.feed_id !== subscription.feed_id) continue;
            const read =
                row.read_override ?? (row.entry_id <= watermark ? 1 : 0);
            unread +=
                (row.filtered_at === null && read === 0 ? 1 : 0) -
                (row.entry_id > watermark ? 1 : 0);
        }
        result.set(subscription.feed_id, unread);
    }
    return result;
};

describe('local development seed', () => {
    it('is deterministic for the same input', () => {
        const again = buildSeedPlan(INPUT);
        expect(again).toEqual(plan);
        expect(seedStatements(again)).toEqual(seedStatements(plan));
    });

    it('shifts the same content when the anchor moves by a week', () => {
        // Weekdays shape the data, so only whole weeks keep it identical.
        const later = buildSeedPlan({
            ...INPUT,
            anchor: INPUT.anchor + 7 * DAY,
        });
        expect(later.entries.map((entry) => entry.title)).toEqual(
            plan.entries.map((entry) => entry.title),
        );
        expect(
            later.entries.map((entry, index) => {
                const before = plan.entries[index];
                return before === undefined
                    ? null
                    : entry.published_at - before.published_at;
            }),
        ).toEqual(plan.entries.map(() => 7 * DAY));
    });

    it('uses unique IDs', () => {
        const unique = (ids: readonly number[]) =>
            new Set(ids).size === ids.length;
        expect(unique(plan.feeds.map((feed) => feed.id))).toBe(true);
        expect(unique(plan.entries.map((entry) => entry.id))).toBe(true);
        expect(plan.feeds[0]?.id).toBe(INPUT.feedIdBase);
        expect(plan.entries[0]?.id).toBe(INPUT.entryIdBase);
        expect(
            unique([
                ...plan.categories.map((row) => row.id),
                ...plan.feedRefreshes.map((row) => row.id),
                ...plan.appTokens.map((row) => row.id),
                plan.mcpConnection.id,
                plan.opmlImport.id,
                ...plan.opmlItems.map((row) => row.id),
            ]),
        ).toBe(true);
        expect(
            unique(plan.subscriptions.map((row) => row.feed_id)) &&
                unique(plan.interactions.map((row) => row.entry_id)),
        ).toBe(true);
    });

    it('links every row to seeded feeds, entries, and categories', () => {
        const feedIds = new Set(plan.feeds.map((feed) => feed.id));
        const subscribed = new Set(
            plan.subscriptions.map((row) => row.feed_id),
        );
        const categories = new Set(plan.categories.map((row) => row.id));
        const entryFeed = new Map(
            plan.entries.map((entry) => [entry.id, entry.feed_id]),
        );
        expect(subscribed).toEqual(feedIds);
        for (const entry of plan.entries) {
            expect(feedIds.has(entry.feed_id)).toBe(true);
            expect(plan.realFeedUrls.has(entry.feed_id)).toBe(false);
        }
        for (const row of plan.interactions) {
            expect(entryFeed.get(row.entry_id)).toBe(row.feed_id);
        }
        for (const row of plan.subscriptions) {
            expect(categories.has(row.category_id)).toBe(true);
            if (row.read_through_entry_id !== null) {
                expect(entryFeed.get(row.read_through_entry_id)).toBe(
                    row.feed_id,
                );
            }
        }
        expect(plan.entryContents.map((row) => row.entry_id)).toEqual(
            plan.entries.map((entry) => entry.id),
        );
        expect(plan.entrySearch.map((row) => row.rowid)).toEqual(
            plan.entries.map((entry) => entry.id),
        );
    });

    it('agrees with the stored counters', () => {
        expect(counterUnread(plan)).toEqual(referenceUnread(plan));
        const totalUnread = [...referenceUnread(plan).values()].reduce(
            (sum, count) => sum + count,
            0,
        );
        expect(totalUnread).toBeGreaterThan(50);
    });

    it('aggregates refresh history exactly', () => {
        const days = new Map<string, { attempts: number; created: number }>();
        for (const row of plan.feedRefreshes) {
            const key = `${row.feed_id}:${dayStart(row.refreshed_at)}`;
            const day = days.get(key) ?? { attempts: 0, created: 0 };
            day.attempts += 1;
            day.created += row.entries_created;
            days.set(key, day);
        }
        expect(plan.dailyRefreshes).toHaveLength(days.size);
        for (const row of plan.dailyRefreshes) {
            expect(row.day_start % DAY).toBe(0);
            expect(days.get(`${row.feed_id}:${row.day_start}`)).toEqual({
                attempts: row.attempts_count,
                created: row.entries_created_count,
            });
            expect(row.attempts_count).toBe(
                row.successes_count + row.failures_count,
            );
        }
        // Every entry was created by one successful refresh.
        const created = plan.feedRefreshes.reduce(
            (sum, row) => sum + row.entries_created,
            0,
        );
        expect(created).toBe(plan.entries.length);
    });

    it('covers every feed state the subscriptions page shows', () => {
        const errors = new Set(
            plan.feeds.map((feed) => feed.last_error_message),
        );
        for (const message of [
            'Feed returned HTTP 403',
            'Feed returned HTTP 429',
            'Feed returned HTTP 503',
            'Feed did not respond within 15 seconds',
            'Feed is not valid XML',
        ]) {
            expect(errors).toContain(message);
        }
        expect(plan.feeds.some((feed) => feed.is_gone === 1)).toBe(true);
        expect(plan.feeds.some((feed) => feed.moved_to_url !== null)).toBe(
            true,
        );
        const healthy = plan.feeds.filter(
            (feed) =>
                feed.last_successful_refresh_at !== null &&
                feed.consecutive_failures === 0,
        );
        expect(healthy.length).toBeGreaterThan(10);
        // Real feeds are due now; fabricated ones are parked in the future.
        for (const feed of plan.feeds) {
            const real = plan.realFeedUrls.has(feed.id);
            expect(feed.next_refresh_at <= INPUT.anchor).toBe(real);
            if (real) expect(feed.last_attempt_at).toBeNull();
        }
        expect(
            plan.feeds.filter(
                (feed) =>
                    !plan.realFeedUrls.has(feed.id) &&
                    feed.last_attempt_at === null,
            ),
        ).toHaveLength(1);
    });

    it('keeps history recent and timestamps in the past', () => {
        for (const row of plan.feedRefreshes) {
            expect(row.refreshed_at).toBeLessThan(INPUT.anchor);
            expect(row.refreshed_at).toBeGreaterThan(INPUT.anchor - 89 * DAY);
        }
        for (const entry of plan.entries) {
            expect(entry.created_at).toBeLessThan(INPUT.anchor);
            expect(entry.published_at).toBeLessThanOrEqual(entry.created_at);
        }
        for (const row of plan.interactions) {
            for (const value of [
                row.read_changed_at,
                row.starred_at,
                row.archived_at,
            ]) {
                if (value !== null) expect(value).toBeLessThan(INPUT.anchor);
            }
        }
    });

    it('gives every fabricated feed a favicon the app can serve', async () => {
        const assets = new Map(
            plan.faviconAssets.map((row) => [row.hash, row]),
        );
        for (const feed of plan.feeds) {
            if (plan.realFeedUrls.has(feed.id)) {
                // Left to the favicon refresh job, which takes NULL first.
                expect(feed.favicon_asset_hash).toBeNull();
                expect(feed.favicon_updated_at).toBeNull();
                continue;
            }
            const asset = assets.get(feed.favicon_asset_hash ?? '');
            expect(asset, feed.name).toBeDefined();
            if (asset === undefined) continue;
            expect(createHash('sha256').update(asset.svg).digest('hex')).toBe(
                asset.hash,
            );
            expect(asset.svg.byteLength).toBeLessThan(4_096);
            // The public route re-sanitizes stored SVGs and serves them only
            // when the result is byte-for-byte identical.
            expect(await sanitizeSvg(asset.svg)).toEqual(asset.svg);
            expect(
                feedFaviconUrl({
                    feedId: feed.id,
                    upstreamUrl: feed.favicon_url,
                    assetHash: feed.favicon_asset_hash,
                }),
            ).toBe(`/api/public/favicons/v1/${asset.hash}.png`);
        }
        expect(plan.faviconAssets).toHaveLength(
            plan.feeds.length - plan.realFeedUrls.size,
        );
    });

    it('writes readable articles', () => {
        for (const row of plan.entryContents) {
            expect(row.encoded_size_bytes).toBe(
                Buffer.byteLength(row.content_html),
            );
        }
        const html = plan.entryContents
            .map((row) => row.content_html)
            .join('\n');
        for (const tag of [
            '<h2>',
            '<ul>',
            '<ol>',
            '<pre><code',
            '<blockquote>',
            '<a href=',
        ]) {
            expect(html).toContain(tag);
        }
        expect(plan.entrySearch.some((row) => /sqlite/iu.test(row.body))).toBe(
            true,
        );
    });

    it('keeps the full seed in ordered, argument-sized cf batches', () => {
        const statements = seedStatements(plan);
        const batches = seedBatches(statements);
        expect(batches.length).toBeGreaterThan(1);
        expect(batches.flat()).toEqual(statements);
        for (const batch of batches) {
            expect(
                Buffer.byteLength(
                    JSON.stringify(batch.map((sql) => ({ sql }))),
                ),
            ).toBeLessThan(131072);
        }
        expect(() => seedBatches(['界'.repeat(50000)])).toThrow(/too large/u);
    });

    it('fits D1 statement limits and never writes protected tables', () => {
        const statements = seedStatements(plan);
        for (const statement of statements) {
            expect(Buffer.byteLength(statement)).toBeLessThan(100_000);
            expect(statement).not.toMatch(
                /\b(passkeys|sessions|security_events|user_access_links)\b/u,
            );
            expect(statement).not.toMatch(
                /^(DELETE FROM|INSERT INTO) users\b/u,
            );
        }
    });

    it('refuses remote or production targets', () => {
        for (const argv of [
            ['--remote'],
            ['--env', 'production'],
            ['--env=production'],
        ]) {
            expect(() => parseSeedOptions(argv, {})).toThrow(/not allowed/u);
        }
        expect(() =>
            parseSeedOptions([], { CLOUDFLARE_ENV: 'production' }),
        ).toThrow(/CLOUDFLARE_ENV/u);
        expect(
            parseSeedOptions(['--user', 'dev', '--persist-to', 'tmp/db'], {}),
        ).toEqual({ user: 'dev', persistTo: 'tmp/db', fetch: undefined });
    });

    it('subscribes to real feeds with no entries, due right away', () => {
        const real = FEEDS.filter((feed) => feed.scenario.kind === 'real');
        expect(real.length).toBeGreaterThanOrEqual(20);
        expect(plan.realFeedUrls.size).toBe(real.length);
        const urls = new Set(plan.realFeedUrls.values());
        expect(urls.size).toBe(real.length);
        for (const feed of FEEDS) {
            const host = new URL(feed.feedUrl).hostname;
            expect(host.endsWith('.example.test'), feed.slug).toBe(
                feed.scenario.kind !== 'real',
            );
            if (feed.scenario.kind === 'real') {
                expect(feed.feedUrl.startsWith('https://'), feed.slug).toBe(
                    true,
                );
            }
        }
        const categories = new Set(plan.categories.map((row) => row.id));
        for (const feed of plan.feeds) {
            if (!plan.realFeedUrls.has(feed.id)) continue;
            expect(urls.has(feed.feed_url)).toBe(true);
            expect(feed.next_refresh_at).toBeLessThanOrEqual(INPUT.anchor);
            expect(feed.last_attempt_at).toBeNull();
            expect(feed.favicon_updated_at).toBeNull();
            expect(
                plan.entries.filter((entry) => entry.feed_id === feed.id),
            ).toHaveLength(0);
            expect(
                plan.feedRefreshes.filter((row) => row.feed_id === feed.id),
            ).toHaveLength(0);
            const subscription = plan.subscriptions.find(
                (row) => row.feed_id === feed.id,
            );
            expect(categories.has(subscription?.category_id ?? -1)).toBe(true);
        }
    });

    it('accepts only a loopback http origin for --fetch', () => {
        for (const [value, origin] of [
            ['http://localhost:5173', 'http://localhost:5173'],
            ['http://localhost:5180/', 'http://localhost:5180'],
            ['http://127.0.0.1:5173', 'http://127.0.0.1:5173'],
            ['http://[::1]:5173', 'http://[::1]:5173'],
        ]) {
            expect(parseFetchOrigin(value)).toBe(origin);
            expect(parseSeedOptions(['--fetch', value], {}).fetch).toBe(origin);
        }
        for (const value of [
            'localhost:5173',
            'https://localhost:5173',
            'http://example.com',
            'http://localhost.example.com',
            'http://larafeed.example.com',
            'http://10.0.0.1:5173',
            'http://0.0.0.0:5173',
            'http://user:secret@localhost:5173',
            'http://localhost:5173/api',
            'http://localhost:5173/?cron=x',
            '',
        ]) {
            expect(() => parseFetchOrigin(value), value).toThrow(/--fetch/u);
            expect(() => parseSeedOptions(['--fetch', value], {})).toThrow(
                /--fetch/u,
            );
        }
        expect(scheduledUrl('http://localhost:5173')).toBe(
            'http://localhost:5173/cdn-cgi/handler/scheduled?cron=*/10+*+*+*+*',
        );
    });

    it('waits for real feeds until the cron would no longer pick them', () => {
        const now = INPUT.anchor;
        const status = (
            feedUrl: string,
            patch: Partial<RealFeedStatus>,
        ): RealFeedStatus => ({
            feedUrl,
            lastAttemptAt: null,
            nextRefreshAt: now - 1,
            consecutiveFailures: 0,
            lastErrorClass: null,
            lastErrorMessage: null,
            entries: 0,
            ...patch,
        });
        const statuses = [
            status('https://a.test/never', {}),
            status('https://a.test/due-again', {
                lastAttemptAt: now - DAY,
                nextRefreshAt: now,
            }),
            status('https://a.test/refreshed', {
                lastAttemptAt: now - 1,
                nextRefreshAt: now + DAY,
                entries: 12,
            }),
            status('https://a.test/failed', {
                lastAttemptAt: now - 1,
                nextRefreshAt: now + DAY,
                consecutiveFailures: 1,
                lastErrorClass: 'http',
            }),
        ];
        expect(
            pendingFeedUrls(
                [
                    ...statuses.map((row) => row.feedUrl),
                    'https://a.test/missing',
                ],
                statuses,
                now,
            ),
        ).toEqual([
            'https://a.test/never',
            'https://a.test/due-again',
            'https://a.test/missing',
        ]);
        expect(statuses.filter(isFailed).map((row) => row.feedUrl)).toEqual([
            'https://a.test/failed',
        ]);
    });
});
