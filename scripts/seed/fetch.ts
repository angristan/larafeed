/*
 * Helpers for `db:seed:local --fetch <origin>`: after seeding, call the local
 * dev server's scheduled handler until every real seeded feed was tried once.
 *
 * The refresh cron (src/worker/refresh/repository.ts, listDueFeeds) picks feeds
 * with `next_refresh_at <= now`, oldest first, at most REFRESH_DUE_LIMIT per
 * run. A finished refresh sets `last_attempt_at` and moves `next_refresh_at`
 * forward, on success and on failure. So a real feed is done once
 * `last_attempt_at` is set and `next_refresh_at` is in the future.
 */

import { sqlValue } from './sql';

/** The cron expression of the refresh trigger in cloudflare.config.ts. */
export const REFRESH_CRON = '*/10 * * * *';

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Returns the origin of a local dev server. Only plain http on a loopback
 * host is accepted, so the flag can never trigger a deployed Worker.
 */
export const parseFetchOrigin = (value: string): string => {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        throw new Error(
            `--fetch needs a URL such as http://localhost:5173, got "${value}".`,
        );
    }
    if (url.protocol !== 'http:') {
        throw new Error(
            `--fetch only accepts http:// loopback origins, got "${value}".`,
        );
    }
    if (!LOOPBACK_HOSTS.has(url.hostname)) {
        throw new Error(
            `--fetch only accepts localhost, 127.0.0.1, or [::1], got "${url.hostname}".`,
        );
    }
    if (
        url.username !== '' ||
        url.password !== '' ||
        url.pathname !== '/' ||
        url.search !== '' ||
        url.hash !== ''
    ) {
        throw new Error(
            `--fetch takes an origin only (no path, query, or credentials), got "${value}".`,
        );
    }
    return url.origin;
};

/** The dev server URL that runs the scheduled handler once. */
export const scheduledUrl = (origin: string): string =>
    `${origin}/cdn-cgi/handler/scheduled?cron=${REFRESH_CRON.replaceAll(' ', '+')}`;

export interface RealFeedStatus {
    readonly feedUrl: string;
    readonly lastAttemptAt: number | null;
    readonly nextRefreshAt: number;
    readonly consecutiveFailures: number;
    readonly lastErrorClass: string | null;
    readonly lastErrorMessage: string | null;
    readonly entries: number;
}

/** Reads refresh state and entry counts of the given feeds, by URL. */
export const realFeedStatusSql = (feedUrls: readonly string[]): string =>
    `SELECT f.feed_url, f.last_attempt_at, f.next_refresh_at,
        f.consecutive_failures, f.last_error_class, f.last_error_message,
        (SELECT COUNT(*) FROM entries e WHERE e.feed_id = f.id) AS entries
    FROM feeds f
    WHERE f.feed_url IN (${feedUrls.map(sqlValue).join(', ')})
    ORDER BY f.feed_url`;

const nullableNumber = (value: unknown): number | null =>
    value === null || value === undefined ? null : Number(value);

const nullableString = (value: unknown): string | null =>
    value === null || value === undefined ? null : String(value);

export const parseRealFeedStatus = (
    rows: readonly Record<string, unknown>[],
): RealFeedStatus[] =>
    rows.map((row) => ({
        feedUrl: String(row.feed_url),
        lastAttemptAt: nullableNumber(row.last_attempt_at),
        nextRefreshAt: Number(row.next_refresh_at),
        consecutiveFailures: Number(row.consecutive_failures),
        lastErrorClass: nullableString(row.last_error_class),
        lastErrorMessage: nullableString(row.last_error_message),
        entries: Number(row.entries),
    }));

/** True while the refresh cron would still pick this feed or never tried it. */
export const isStillDue = (status: RealFeedStatus, now: number): boolean =>
    status.lastAttemptAt === null || status.nextRefreshAt <= now;

/** Feed URLs that are missing from the database or still due. */
export const pendingFeedUrls = (
    feedUrls: readonly string[],
    statuses: readonly RealFeedStatus[],
    now: number,
): string[] => {
    const byUrl = new Map(statuses.map((status) => [status.feedUrl, status]));
    return feedUrls.filter((url) => {
        const status = byUrl.get(url);
        return status === undefined || isStillDue(status, now);
    });
};

/** The last refresh of this feed failed. */
export const isFailed = (status: RealFeedStatus): boolean =>
    status.consecutiveFailures > 0 || status.lastErrorClass !== null;

/**
 * How far back `backdateRealFeedsSql` moves the real feeds' history: past
 * the charts' default 30-day range, so the first fetch's backlog does not
 * dwarf the daily bars there.
 */
export const BACKDATE_WINDOW_MS = 45 * 24 * 60 * 60 * 1000;

/**
 * A first fetch stores a feed's whole backlog with one `created_at`, so the
 * charts show a single tall bar on the seed day. This rewrites the real
 * feeds as if they had been followed for 45 days: the feed and its
 * subscriptions date from then, and each entry arrives when it was
 * published, or on that first day for older posts. Times only move back.
 */
export const backdateRealFeedsSql = (
    feedUrls: readonly string[],
    now: number,
): string => {
    const since = now - BACKDATE_WINDOW_MS;
    const realFeeds = `SELECT id FROM feeds WHERE feed_url IN (${feedUrls
        .map(sqlValue)
        .join(', ')})`;
    return `UPDATE feeds SET created_at = MIN(created_at, ${since})
    WHERE id IN (${realFeeds});
UPDATE feed_subscriptions SET created_at = MIN(created_at, ${since})
    WHERE feed_id IN (${realFeeds});
UPDATE entries SET created_at = MAX(published_at, ${since})
    WHERE feed_id IN (${realFeeds})
      AND MAX(published_at, ${since}) < created_at;`;
};
