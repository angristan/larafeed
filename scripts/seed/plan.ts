/*
 * Builds the rows of the local development seed from the content in
 * data.ts. Pure and deterministic: the same input gives the same rows.
 *
 * For each fabricated feed the generator simulates its refresh history
 * from the subscription to the anchor time: regular attempts, a shared
 * outage 40 days ago, rare random failures, and the feed's own failure
 * scenario at the end. Entries are ingested by the first successful
 * refresh after they were published, so entry IDs, created_at, refresh
 * history, and the daily aggregates agree with each other the way they
 * would after real refreshes.
 */

import { createHash } from 'node:crypto';

import { sanitizeArticleHtml } from '../../src/worker/feeds/sanitize';
import {
    compileFilterRules,
    matchesSubscriptionFilter,
    serializeFilterRules,
} from '../../src/worker/subscriptions/filter';
import {
    APP_TOKENS,
    type ArticleStyle,
    CATEGORIES,
    type CategoryKey,
    CODE_SNIPPETS,
    type FailureKind,
    FEEDS,
    MCP_CLIENT,
    OPML_IMPORT,
    type ReadingHabit,
    type SeedFeed,
    STYLES,
} from './data';

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

/** Fixed seed of the pseudo-random generator. */
const SEED = 0x1a2f_eed5;

// Refresh constants mirrored from src/worker/refresh/types.ts.
const FAILED_REFRESH_BACKOFF_MS = [
    1 * HOUR,
    3 * HOUR,
    6 * HOUR,
    12 * HOUR,
    24 * HOUR,
] as const;
const GONE_AFTER_NOT_FOUND_REFRESHES = 10;
const OPML_ITEM_MAX_ATTEMPTS = 5;
/** A feed returns at most this many entries, as most publishers do. */
const FEED_WINDOW = 20;
/**
 * Fabricated feeds are due again a month after the anchor. Local cron runs
 * then refresh the real feeds and leave the seeded states alone. The UI
 * does not show next_refresh_at.
 */
const PARKED_REFRESH_DELAY = 30 * DAY;

export type SqlValue = string | number | null | Uint8Array;

export type CategoryRow = {
    id: number;
    user_id: number;
    name: string;
    created_at: number;
    updated_at: number;
};

export type FeedRow = {
    id: number;
    name: string;
    feed_url: string;
    site_url: string | null;
    favicon_url: string | null;
    feed_favicon_url: string | null;
    favicon_asset_hash: string | null;
    favicon_is_dark: number | null;
    favicon_updated_at: number | null;
    etag: string | null;
    last_modified: string | null;
    is_gone: number;
    consecutive_failures: number;
    consecutive_not_found_failures: number;
    consecutive_unchanged_refreshes: number;
    last_attempt_at: number | null;
    last_successful_refresh_at: number | null;
    last_failed_refresh_at: number | null;
    latest_entry_at: number | null;
    next_refresh_at: number;
    last_error_class: string | null;
    last_error_message: string | null;
    moved_to_url: string | null;
    created_at: number;
    updated_at: number;
};

export type FaviconSvgAssetRow = {
    hash: string;
    svg: Uint8Array;
    created_at: number;
};

export type EntryRow = {
    id: number;
    feed_id: number;
    deduplication_key: Uint8Array;
    source_id: string;
    title: string;
    url: string;
    author: string | null;
    published_at: number;
    source_updated_at: number | null;
    content_status: 'stored';
    created_at: number;
    updated_at: number;
    search_indexed_at: number;
};

export type EntryContentRow = {
    entry_id: number;
    content_html: string;
    content_hash: Uint8Array;
    encoded_size_bytes: number;
    created_at: number;
    updated_at: number;
};

export type EntrySearchRow = {
    rowid: number;
    title: string;
    author: string;
    body: string;
};

export type FeedRefreshRow = {
    id: number;
    feed_id: number;
    job_id: null;
    refreshed_at: number;
    was_successful: number;
    was_not_modified: number;
    http_status: number | null;
    entries_seen: number;
    entries_created: number;
    entries_updated: number;
    duration_ms: number;
    error_class: string | null;
    error_message: string | null;
    created_at: number;
};

export type DailyRefreshRow = {
    feed_id: number;
    day_start: number;
    attempts_count: number;
    successes_count: number;
    failures_count: number;
    entries_created_count: number;
    created_at: number;
    updated_at: number;
};

export type SubscriptionRow = {
    user_id: number;
    feed_id: number;
    category_id: number;
    custom_feed_name: string | null;
    filter_rules_json: string | null;
    read_through_entry_id: number | null;
    created_at: number;
    updated_at: number;
};

export type InteractionRow = {
    user_id: number;
    feed_id: number;
    entry_id: number;
    read_override: number | null;
    read_changed_at: number | null;
    starred_at: number | null;
    archived_at: number | null;
    filtered_at: number | null;
    created_at: number;
    updated_at: number;
};

export type DailyActivityRow = {
    user_id: number;
    feed_id: number;
    day_start: number;
    marked_read_count: number;
    marked_unread_count: number;
    saved_count: number;
    unsaved_count: number;
    created_at: number;
    updated_at: number;
};

export type AppTokenRow = {
    id: number;
    user_id: number;
    name: string;
    token_hash: Uint8Array;
    token_prefix: string;
    scopes_json: string;
    fever_verifier_hash: Uint8Array | null;
    last_used_at: number | null;
    expires_at: null;
    revoked_at: null;
    created_at: number;
};

export type McpConnectionRow = {
    id: number;
    user_id: number;
    client_id: string;
    created_at: number;
    revoked_at: null;
};

export type OpmlImportRow = {
    id: number;
    user_id: number;
    source_filename: string;
    state: 'completed';
    total_items: number;
    succeeded_items: number;
    failed_items: number;
    skipped_items: number;
    started_at: number;
    completed_at: number;
    created_at: number;
    updated_at: number;
};

export type OpmlItemRow = {
    id: number;
    import_id: number;
    user_id: number;
    position: number;
    operation_id: string;
    job_id: null;
    title: string;
    feed_url: string;
    normalized_feed_url: string;
    site_url: string;
    category_path_json: string;
    state: 'succeeded' | 'failed' | 'skipped';
    attempt_count: number;
    max_attempts: number;
    feed_id: number | null;
    category_id: number;
    error_class: string | null;
    error_message: string | null;
    started_at: number;
    completed_at: number;
    created_at: number;
    updated_at: number;
};

export interface SeedInput {
    /** "Now" for the seed, in Unix milliseconds. */
    readonly anchor: number;
    readonly user: { readonly id: number; readonly username: string };
    /** The next free feed ID (feed_id_sequence.next_id). */
    readonly feedIdBase: number;
    /** The next free entry ID (entry_id_sequence.next_id). */
    readonly entryIdBase: number;
}

export interface SeedPlan {
    readonly input: SeedInput;
    /** Every URL a fabricated feed may have; reset deletes these feeds. */
    readonly fabricatedFeedUrls: readonly string[];
    readonly categories: readonly CategoryRow[];
    readonly feeds: readonly FeedRow[];
    /** Favicons of the fabricated feeds, one per feed. */
    readonly faviconAssets: readonly FaviconSvgAssetRow[];
    /** Real feeds by ID. Their rows are skipped when the URL exists. */
    readonly realFeedUrls: ReadonlyMap<number, string>;
    readonly entries: readonly EntryRow[];
    readonly entryContents: readonly EntryContentRow[];
    readonly entrySearch: readonly EntrySearchRow[];
    readonly feedRefreshes: readonly FeedRefreshRow[];
    readonly dailyRefreshes: readonly DailyRefreshRow[];
    readonly subscriptions: readonly SubscriptionRow[];
    readonly interactions: readonly InteractionRow[];
    readonly dailyActivity: readonly DailyActivityRow[];
    readonly appTokens: readonly AppTokenRow[];
    /** Plaintext app tokens, printed for local API clients. */
    readonly appTokenSecrets: readonly {
        readonly name: string;
        readonly token: string;
    }[];
    readonly mcpEnabledAt: number;
    readonly mcpConnection: McpConnectionRow;
    /** The OAuth grant record the settings page lists, for OAUTH_KV. */
    readonly mcpGrant: { readonly key: string; readonly value: string };
    readonly opmlImport: OpmlImportRow;
    readonly opmlItems: readonly OpmlItemRow[];
}

// --- Pseudo-random numbers -------------------------------------------------

export interface Random {
    /** Uniform in [0, 1). */
    readonly next: () => number;
    readonly int: (min: number, max: number) => number;
    readonly chance: (probability: number) => boolean;
    readonly pick: <T>(items: readonly T[]) => T;
    readonly shuffle: <T>(items: readonly T[]) => T[];
    /** Exponential with the given mean. */
    readonly exponential: (mean: number) => number;
}

const hashString = (value: string): number => {
    let hash = 0x811c9dc5;
    for (let index = 0; index < value.length; index += 1) {
        hash ^= value.charCodeAt(index);
        hash = Math.imul(hash, 0x01000193);
    }
    return hash >>> 0;
};

/** mulberry32: small, fast, and good enough for test data. */
export const makeRandom = (seed: number | string): Random => {
    let state =
        (typeof seed === 'string' ? hashString(seed) : seed >>> 0) ^ SEED;
    const next = () => {
        state = (state + 0x6d2b79f5) | 0;
        let t = state;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
    const int = (min: number, max: number) =>
        min + Math.floor(next() * (max - min + 1));
    return {
        next,
        int,
        chance: (probability) => next() < probability,
        pick: (items) => {
            const item = items[Math.floor(next() * items.length)];
            if (item === undefined) throw new Error('pick from empty list');
            return item;
        },
        shuffle: (items) => {
            const result = [...items];
            for (let index = result.length - 1; index > 0; index -= 1) {
                const other = Math.floor(next() * (index + 1));
                [result[index], result[other]] = [
                    result[other] as (typeof result)[number],
                    result[index] as (typeof result)[number],
                ];
            }
            return result;
        },
        exponential: (mean) => -mean * Math.log(1 - next()),
    };
};

/** Unique random IDs in the app's range (1 to 2^53 - 1). */
const makeIdSource = (random: Random) => {
    const used = new Set<number>();
    return () => {
        for (;;) {
            const id =
                Math.floor(random.next() * 2 ** 21) * 2 ** 32 +
                Math.floor(random.next() * 2 ** 32);
            if (id > 0 && !used.has(id)) {
                used.add(id);
                return id;
            }
        }
    };
};

// --- Small helpers -----------------------------------------------------------

export const dayStart = (time: number): number => time - (time % DAY);

const sha256 = (value: string): Uint8Array =>
    new Uint8Array(createHash('sha256').update(value, 'utf8').digest());

const md5Hex = (value: string): string =>
    createHash('md5').update(value, 'utf8').digest('hex');

const base64Url = (bytes: Uint8Array): string =>
    Buffer.from(bytes)
        .toString('base64')
        .replaceAll('+', '-')
        .replaceAll('/', '_')
        .replace(/=+$/u, '');

const escapeHtml = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;');

const capitalize = (value: string): string =>
    value.charAt(0).toUpperCase() + value.slice(1);

const fill = (template: string, subject: string): string =>
    template.replaceAll('{S}', capitalize(subject)).replaceAll('{s}', subject);

const slugify = (title: string): string =>
    title
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/gu, '-')
        .replace(/^-|-$/gu, '');

const isFabricated = (feed: SeedFeed): boolean => feed.scenario.kind !== 'real';

// --- Favicons ----------------------------------------------------------------

const NO_FAVICON = {
    favicon_url: null,
    feed_favicon_url: null,
    favicon_asset_hash: null,
    favicon_is_dark: null,
    favicon_updated_at: null,
} as const;

/** Muted color from the slug: fixed saturation and lightness, varied hue. */
const faviconColor = (slug: string): string => {
    const hue = hashString(slug) % 360;
    const saturation = 0.32;
    const lightness = 0.42;
    const chroma = (1 - Math.abs(2 * lightness - 1)) * saturation;
    const channel = (offset: number) => {
        const k = (offset + hue / 30) % 12;
        const value =
            lightness - (chroma / 2) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(value * 255)
            .toString(16)
            .padStart(2, '0');
    };
    return `#${channel(0)}${channel(8)}${channel(4)}`;
};

/** "The Query Planner" gives "QP", "Borrowed Time" gives "BT". */
const faviconInitials = (name: string): string => {
    const words = name
        .split(/\s+/u)
        .filter((word) => /^[A-Za-z0-9]/u.test(word) && word !== 'The');
    return words
        .slice(0, 2)
        .map((word) => word.charAt(0).toUpperCase())
        .join('');
};

/**
 * A 32×32 rounded square with the feed's initials. The markup is written
 * exactly as the app's SVG sanitizer prints it (src/worker/favicons/svg.ts):
 * the public favicon route re-sanitizes stored bytes and refuses any
 * difference. The tests check this.
 */
export const faviconSvg = (feed: SeedFeed): string => {
    const initials = faviconInitials(feed.name);
    const single = initials.length === 1;
    return [
        '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32">',
        `<rect width="32" height="32" rx="7" fill="${faviconColor(feed.slug)}"/>`,
        `<text x="16" y="${single ? 22 : 21}" fill="#ffffff"`,
        ' font-family="system-ui, -apple-system, Segoe UI, Roboto, Helvetica, Arial, sans-serif"',
        ` font-size="${single ? 18 : 14}" font-weight="600" text-anchor="middle">${initials}</text>`,
        '</svg>',
    ].join('');
};

// --- Articles ---------------------------------------------------------------

interface Article {
    readonly html: string;
    /** Plain text for the search index, shaped like the indexer's output. */
    readonly text: string;
}

const writeArticle = (
    feed: SeedFeed,
    style: ArticleStyle,
    subject: string,
    random: Random,
): Article => {
    const html: string[] = [];
    const text: string[] = [];
    const paragraph = (value: string) => {
        html.push(`<p>${escapeHtml(value)}</p>`);
        text.push(value);
    };
    const heading = (value: string) => {
        html.push(`<h2>${escapeHtml(value)}</h2>`);
        text.push(`## ${value}`);
    };
    const [firstHeading, secondHeading] = random.shuffle(style.headings);
    const paragraphs = random.shuffle(style.paragraphs);

    paragraph(fill(random.pick(style.intros), subject));
    heading(firstHeading ?? 'Background');
    paragraph(fill(paragraphs[0] ?? '', subject));
    if (random.chance(0.7)) {
        const items = random
            .shuffle(style.listItems)
            .slice(0, random.int(3, 4));
        const tag = random.chance(0.5) ? 'ul' : 'ol';
        paragraph(random.pick(style.listIntros));
        html.push(
            `<${tag}>${items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</${tag}>`,
        );
        text.push(items.map((item) => `- ${item}`).join('\n'));
    }
    heading(secondHeading ?? 'What changed');
    paragraph(fill(paragraphs[1] ?? '', subject));
    if (feed.code !== undefined && random.chance(0.75)) {
        const snippet = random.pick(CODE_SNIPPETS[feed.code]);
        html.push(
            `<pre><code class="language-${feed.code}">${escapeHtml(snippet)}</code></pre>`,
        );
        text.push(snippet);
    } else if (random.chance(0.6)) {
        const quote = random.pick(style.quotes);
        html.push(`<blockquote><p>${escapeHtml(quote)}</p></blockquote>`);
        text.push(quote);
    }
    if (random.chance(0.5)) paragraph(fill(paragraphs[2] ?? '', subject));
    const closing = random
        .pick(style.closings)
        .replaceAll('{site}', feed.siteUrl);
    html.push(`<p>${closing}</p>`);
    text.push(closing.replace(/<[^>]+>/gu, ''));

    return {
        html: sanitizeArticleHtml(html.join('\n'), feed.siteUrl),
        text: text.join('\n\n'),
    };
};

const sponsoredArticle = (feed: SeedFeed, title: string): Article => {
    const body = `${title.replace(/^Sponsored: /u, '')}. This post is paid for by a partner of ${feed.name}.`;
    return {
        html: sanitizeArticleHtml(`<p>${escapeHtml(body)}</p>`, feed.siteUrl),
        text: body,
    };
};

// --- Refresh simulation ------------------------------------------------------

interface Failure {
    readonly errorClass: string;
    readonly message: string;
    readonly httpStatus: number | null;
    readonly notFound: boolean;
    readonly retryAfterMs?: number;
    readonly durationMs: number;
}

const httpFailure = (status: number, durationMs: number): Failure => ({
    errorClass: 'FeedHttpError',
    message: `Feed returned HTTP ${status}`,
    httpStatus: status,
    notFound: status === 404 || status === 410,
    durationMs,
});

const timeoutFailure: Failure = {
    errorClass: 'FeedTimeoutError',
    message: 'Feed did not respond within 15 seconds',
    httpStatus: null,
    notFound: false,
    durationMs: 15_000,
};

const networkFailure = (durationMs: number): Failure => ({
    errorClass: 'FeedNetworkError',
    message: 'Could not connect to the feed server',
    httpStatus: null,
    notFound: false,
    durationMs,
});

const scenarioFailure = (kind: FailureKind, random: Random): Failure => {
    switch (kind) {
        case 'forbidden':
            return httpFailure(403, random.int(80, 300));
        case 'rate-limited':
            return {
                ...httpFailure(429, random.int(60, 200)),
                retryAfterMs: 2 * HOUR,
            };
        case 'timeout':
            return timeoutFailure;
        case 'invalid-xml':
            return {
                errorClass: 'FeedParseError',
                message: 'Feed is not valid XML',
                httpStatus: null,
                notFound: false,
                durationMs: random.int(200, 700),
            };
        case 'server-error':
            return httpFailure(503, random.int(100, 600));
    }
};

interface Attempt {
    readonly at: number;
    readonly failure: Failure | null;
    readonly durationMs: number;
    created: number;
    seen: number;
}

/** Attempts from the subscription to the anchor, oldest first. */
const simulateRefreshes = (
    feed: SeedFeed,
    subscribedAt: number,
    anchor: number,
    random: Random,
): Attempt[] => {
    const scenario = feed.scenario;
    const scenarioStart =
        scenario.kind === 'failing' ||
        scenario.kind === 'gone' ||
        scenario.kind === 'moved'
            ? anchor - scenario.hours * HOUR
            : null;
    // A shared outage 40 days ago: most refreshes fail for about a day.
    const outageStart = dayStart(anchor) - 40 * DAY + 5 * HOUR;
    const outageEnd = outageStart + 30 * HOUR;
    const interval =
        Math.min(8, Math.max(1, Math.round(12 / feed.postsPerWeek))) * HOUR;

    const attempts: Attempt[] = [];
    let at = subscribedAt;
    let failures = 0;
    while (at < anchor - MINUTE) {
        let failure: Failure | null = null;
        // The first attempt is the subscription itself, which succeeded.
        if (attempts.length > 0) {
            if (scenarioStart !== null && at >= scenarioStart) {
                failure =
                    scenario.kind === 'failing'
                        ? scenarioFailure(scenario.failure, random)
                        : httpFailure(
                              scenario.kind === 'gone' ? scenario.status : 404,
                              random.int(60, 250),
                          );
            } else if (
                at >= outageStart &&
                at < outageEnd &&
                random.chance(0.85)
            ) {
                failure = random.chance(0.7)
                    ? networkFailure(random.int(20, 3_000))
                    : timeoutFailure;
            } else if (random.chance(0.012)) {
                failure = random.chance(0.5)
                    ? httpFailure(
                          random.pick([500, 502, 503]),
                          random.int(100, 900),
                      )
                    : timeoutFailure;
            }
        }
        attempts.push({
            at,
            failure,
            durationMs: failure?.durationMs ?? random.int(120, 900),
            created: 0,
            seen: 0,
        });
        if (failure === null) {
            failures = 0;
            at += Math.round(interval * (0.85 + random.next() * 0.3));
        } else {
            failures += 1;
            const backoff =
                FAILED_REFRESH_BACKOFF_MS[
                    Math.min(failures, FAILED_REFRESH_BACKOFF_MS.length) - 1
                ] ?? DAY;
            at += Math.max(backoff, failure.retryAfterMs ?? 0);
        }
    }
    return attempts;
};

/** Publication times: weekdays and daytime (UTC) are more likely. */
const publishTimes = (
    postsPerWeek: number,
    from: number,
    to: number,
    random: Random,
): number[] => {
    const count = Math.max(
        1,
        Math.round((postsPerWeek * (to - from)) / (7 * DAY)),
    );
    const times: number[] = [];
    while (times.length < count) {
        const day = dayStart(from + random.next() * (to - from));
        const weekday = new Date(day).getUTCDay();
        if ((weekday === 0 || weekday === 6) && random.chance(0.6)) continue;
        const time = day + Math.round((6 + random.next() * 14) * HOUR);
        if (time >= from && time < to) times.push(time);
    }
    return times.sort((left, right) => left - right);
};

// --- Plan ---------------------------------------------------------------------

interface DraftEntry {
    readonly feedIndex: number;
    readonly title: string;
    readonly url: string;
    readonly author: string | null;
    readonly publishedAt: number;
    readonly sourceUpdatedAt: number | null;
    readonly createdAt: number;
    readonly article: Article;
}

const DEFAULT_HABIT: ReadingHabit = { markedReadDaysAgo: null, readShare: 0.4 };

export const buildSeedPlan = (input: SeedInput): SeedPlan => {
    const { anchor, user } = input;
    const userRandom = makeRandom(`user:${user.id}`);
    const nextId = makeIdSource(userRandom);

    // Categories --------------------------------------------------------------
    const categoryIds = new Map<CategoryKey, number>();
    const categories: CategoryRow[] = CATEGORIES.map((category) => {
        const id = nextId();
        categoryIds.set(category.key, id);
        const createdAt = anchor - 88 * DAY - HOUR;
        return {
            id,
            user_id: user.id,
            name: category.name,
            created_at: createdAt,
            updated_at: createdAt,
        };
    });
    const categoryId = (key: CategoryKey): number => {
        const id = categoryIds.get(key);
        if (id === undefined) throw new Error(`unknown category ${key}`);
        return id;
    };

    // Feeds, refresh history, and draft entries ------------------------------
    const feeds: FeedRow[] = [];
    const realFeedUrls = new Map<number, string>();
    const feedRefreshes: FeedRefreshRow[] = [];
    const drafts: DraftEntry[] = [];
    const subscribedAtByFeed = new Map<number, number>();
    const feedIdOf = (index: number) => input.feedIdBase + index;
    const faviconAssets: FaviconSvgAssetRow[] = [];
    const addFavicon = (feed: SeedFeed, updatedAt: number) => {
        const svg = faviconSvg(feed);
        const hash = Buffer.from(sha256(svg)).toString('hex');
        if (!faviconAssets.some((asset) => asset.hash === hash)) {
            faviconAssets.push({
                hash,
                svg: new TextEncoder().encode(svg),
                created_at: updatedAt,
            });
        }
        return {
            favicon_url: `${feed.siteUrl}favicon.svg`,
            feed_favicon_url: null,
            favicon_asset_hash: hash,
            // The app only measures darkness for PNG favicons.
            favicon_is_dark: null,
            favicon_updated_at: updatedAt,
        };
    };

    FEEDS.forEach((feed, feedIndex) => {
        const id = feedIdOf(feedIndex);
        const random = makeRandom(`feed:${feed.slug}`);
        const parkedRefreshAt =
            anchor + PARKED_REFRESH_DELAY + feedIndex * MINUTE;
        const scenario = feed.scenario;

        if (scenario.kind === 'real' || scenario.kind === 'never') {
            const createdAt =
                scenario.kind === 'real'
                    ? anchor - 5 * MINUTE
                    : anchor - 25 * MINUTE;
            subscribedAtByFeed.set(id, createdAt);
            if (scenario.kind === 'real') realFeedUrls.set(id, feed.feedUrl);
            feeds.push({
                id,
                name: feed.name,
                feed_url: feed.feedUrl,
                site_url: feed.siteUrl,
                // Real feeds get their favicon from the favicon refresh job,
                // which picks feeds whose favicon_updated_at is NULL first.
                ...(scenario.kind === 'real'
                    ? NO_FAVICON
                    : addFavicon(feed, createdAt + MINUTE)),
                etag: null,
                last_modified: null,
                is_gone: 0,
                consecutive_failures: 0,
                consecutive_not_found_failures: 0,
                consecutive_unchanged_refreshes: 0,
                last_attempt_at: null,
                last_successful_refresh_at: null,
                last_failed_refresh_at: null,
                latest_entry_at: null,
                // Real feeds are due now, oldest first, so the next cron run
                // picks all of them before anything else.
                next_refresh_at:
                    scenario.kind === 'real'
                        ? anchor - 10 * MINUTE + feedIndex
                        : parkedRefreshAt,
                last_error_class: null,
                last_error_message: null,
                moved_to_url: null,
                created_at: createdAt,
                updated_at: createdAt,
            });
            return;
        }

        const subscribedAt =
            anchor -
            (feed.subscribedDaysAgo ?? 88) * DAY +
            Math.round(random.next() * 6 * HOUR);
        subscribedAtByFeed.set(id, subscribedAt);
        const attempts = simulateRefreshes(feed, subscribedAt, anchor, random);
        const successes = attempts.filter(
            (attempt) => attempt.failure === null,
        );

        // Entries: a backlog published before the subscription, then new posts.
        const style = STYLES[feed.category];
        const titleChoices = random.shuffle(
            style.titles.flatMap((template) =>
                feed.subjects.map((subject) => ({ template, subject })),
            ),
        );
        const published = publishTimes(
            feed.postsPerWeek,
            subscribedAt - 30 * DAY,
            anchor - 30 * MINUTE,
            random,
        );
        const sponsored = (feed.filteredTitles ?? []).map((title) => ({
            title,
            at:
                published[Math.floor(published.length * random.next())] ??
                subscribedAt,
        }));
        const backlog = published.filter((time) => time < subscribedAt);
        const keptFrom =
            backlog.length > 10 ? backlog[backlog.length - 10] : undefined;

        const ingestTime = (publishedAt: number): Attempt | undefined =>
            successes.find((attempt) => attempt.at >= publishedAt);

        const add = (title: string, publishedAt: number, article: Article) => {
            if (keptFrom !== undefined && publishedAt < keptFrom) return;
            const attempt = ingestTime(publishedAt);
            if (attempt === undefined) return;
            attempt.created += 1;
            const date = new Date(publishedAt);
            const url = `${feed.siteUrl}${date.getUTCFullYear()}/${String(
                date.getUTCMonth() + 1,
            ).padStart(2, '0')}/${slugify(title)}/`;
            const updated =
                random.chance(0.15) && publishedAt + 2 * DAY < anchor
                    ? publishedAt + random.int(1, 48) * HOUR
                    : null;
            drafts.push({
                feedIndex,
                title,
                url,
                author: random.pick(feed.authors),
                publishedAt,
                sourceUpdatedAt: updated,
                createdAt: attempt.at,
                article,
            });
        };

        published.forEach((publishedAt, index) => {
            const choice = titleChoices[index % titleChoices.length];
            if (choice === undefined) return;
            const round = Math.floor(index / titleChoices.length);
            const title =
                fill(choice.template, choice.subject) +
                (round > 0 ? `, part ${round + 1}` : '');
            add(
                title,
                publishedAt,
                writeArticle(feed, style, choice.subject, random),
            );
        });
        for (const { title, at } of sponsored) {
            add(title, at + 3 * HOUR, sponsoredArticle(feed, title));
        }

        // History rows and the feed's refresh state.
        let ingested = 0;
        let unchanged = 0;
        let lastSuccess: number | null = null;
        let lastFailure: Attempt | null = null;
        let trailingFailures = 0;
        let trailingNotFound = 0;
        for (const attempt of attempts) {
            const failure = attempt.failure;
            const notModified =
                failure === null &&
                attempt.created === 0 &&
                feed.etag === true &&
                attempt !== attempts[0];
            if (failure === null) {
                ingested += attempt.created;
                attempt.seen = notModified
                    ? 0
                    : Math.min(FEED_WINDOW, ingested);
                unchanged =
                    attempt.created > 0 ? 0 : Math.min(5, unchanged + 1);
                lastSuccess = attempt.at;
                trailingFailures = 0;
                trailingNotFound = 0;
            } else {
                lastFailure = attempt;
                trailingFailures += 1;
                trailingNotFound = failure.notFound ? trailingNotFound + 1 : 0;
            }
            feedRefreshes.push({
                id: nextId(),
                feed_id: id,
                job_id: null,
                refreshed_at: attempt.at,
                was_successful: failure === null ? 1 : 0,
                was_not_modified: notModified ? 1 : 0,
                http_status:
                    failure === null
                        ? notModified
                            ? 304
                            : 200
                        : failure.httpStatus,
                entries_seen: attempt.seen,
                entries_created: attempt.created,
                entries_updated: 0,
                duration_ms: notModified
                    ? Math.round(attempt.durationMs / 3)
                    : attempt.durationMs,
                error_class: failure?.errorClass ?? null,
                error_message: failure?.message ?? null,
                created_at: attempt.at,
            });
        }
        const lastAttempt = attempts[attempts.length - 1];
        const trailing = trailingFailures > 0 ? lastFailure?.failure : null;
        const feedEntries = drafts.filter(
            (draft) => draft.feedIndex === feedIndex,
        );
        const latestEntryAt = feedEntries.reduce<number | null>(
            (latest, draft) =>
                latest === null
                    ? draft.publishedAt
                    : Math.max(latest, draft.publishedAt),
            null,
        );
        const lastChange = [...successes]
            .reverse()
            .find((attempt) => attempt.created > 0);
        feeds.push({
            id,
            name: feed.name,
            feed_url: feed.feedUrl,
            site_url: feed.siteUrl,
            ...addFavicon(feed, anchor - 2 * DAY),
            etag:
                feed.etag === true
                    ? `W/"${hashString(`${feed.slug}:${lastChange?.at ?? 0}`).toString(16)}"`
                    : null,
            last_modified:
                lastChange === undefined
                    ? null
                    : new Date(lastChange.at).toUTCString(),
            is_gone: trailingNotFound >= GONE_AFTER_NOT_FOUND_REFRESHES ? 1 : 0,
            consecutive_failures: trailingFailures,
            consecutive_not_found_failures: trailingNotFound,
            consecutive_unchanged_refreshes: unchanged,
            last_attempt_at: lastAttempt?.at ?? null,
            last_successful_refresh_at: lastSuccess,
            last_failed_refresh_at: lastFailure?.at ?? null,
            latest_entry_at: latestEntryAt,
            next_refresh_at: parkedRefreshAt,
            last_error_class: trailing?.errorClass ?? null,
            last_error_message: trailing?.message ?? null,
            moved_to_url:
                scenario.kind === 'moved' && trailingNotFound > 0
                    ? scenario.movedTo
                    : null,
            created_at: subscribedAt,
            updated_at: lastAttempt?.at ?? subscribedAt,
        });
    });

    // Entries get IDs in ingestion order, like the entry ID sequence does.
    drafts.sort(
        (left, right) =>
            left.createdAt - right.createdAt ||
            left.publishedAt - right.publishedAt ||
            left.feedIndex - right.feedIndex ||
            left.title.localeCompare(right.title),
    );
    const entries: EntryRow[] = [];
    const entryContents: EntryContentRow[] = [];
    const entrySearch: EntrySearchRow[] = [];
    drafts.forEach((draft, index) => {
        const id = input.entryIdBase + index;
        const updatedAt = draft.createdAt;
        entries.push({
            id,
            feed_id: feedIdOf(draft.feedIndex),
            deduplication_key: sha256(`id:${draft.url}`),
            source_id: draft.url,
            title: draft.title,
            url: draft.url,
            author: draft.author,
            published_at: draft.publishedAt,
            source_updated_at: draft.sourceUpdatedAt,
            content_status: 'stored',
            created_at: draft.createdAt,
            updated_at: updatedAt,
            // Indexed below, in the same run.
            search_indexed_at: updatedAt,
        });
        entryContents.push({
            entry_id: id,
            content_html: draft.article.html,
            content_hash: sha256(draft.article.html),
            encoded_size_bytes: Buffer.byteLength(draft.article.html, 'utf8'),
            created_at: draft.createdAt,
            updated_at: updatedAt,
        });
        entrySearch.push({
            rowid: id,
            title: draft.title,
            author: draft.author ?? '',
            body: draft.article.text,
        });
    });

    // Daily refresh aggregates, exactly the sum of the history rows.
    const dailyRefreshMap = new Map<string, DailyRefreshRow>();
    for (const refresh of feedRefreshes) {
        const day = dayStart(refresh.refreshed_at);
        const key = `${refresh.feed_id}:${day}`;
        const row = dailyRefreshMap.get(key) ?? {
            feed_id: refresh.feed_id,
            day_start: day,
            attempts_count: 0,
            successes_count: 0,
            failures_count: 0,
            entries_created_count: 0,
            created_at: refresh.created_at,
            updated_at: refresh.created_at,
        };
        row.attempts_count += 1;
        row.successes_count += refresh.was_successful;
        row.failures_count += 1 - refresh.was_successful;
        row.entries_created_count += refresh.entries_created;
        row.created_at = Math.min(row.created_at, refresh.created_at);
        row.updated_at = Math.max(row.updated_at, refresh.created_at);
        dailyRefreshMap.set(key, row);
    }

    // Subscriptions, reading state, and activity -----------------------------
    const subscriptions: SubscriptionRow[] = [];
    const interactions: InteractionRow[] = [];
    const activity = new Map<string, DailyActivityRow>();
    const recordActivity = (
        feedId: number,
        at: number,
        kind:
            | 'marked_read_count'
            | 'marked_unread_count'
            | 'saved_count'
            | 'unsaved_count',
    ) => {
        const day = dayStart(at);
        const key = `${feedId}:${day}`;
        const row = activity.get(key) ?? {
            user_id: user.id,
            feed_id: feedId,
            day_start: day,
            marked_read_count: 0,
            marked_unread_count: 0,
            saved_count: 0,
            unsaved_count: 0,
            created_at: at,
            updated_at: at,
        };
        row[kind] += 1;
        row.created_at = Math.min(row.created_at, at);
        row.updated_at = Math.max(row.updated_at, at);
        activity.set(key, row);
    };
    const latest = anchor - MINUTE;
    const contentByEntry = new Map(
        entryContents.map((row) => [row.entry_id, row] as const),
    );

    FEEDS.forEach((feed, feedIndex) => {
        const feedId = feedIdOf(feedIndex);
        const random = makeRandom(`reading:${user.id}:${feed.slug}`);
        const subscribedAt = subscribedAtByFeed.get(feedId) ?? anchor;
        const feedEntries = entries.filter((entry) => entry.feed_id === feedId);
        const habit = feed.reading ?? DEFAULT_HABIT;
        const markTime =
            habit.markedReadDaysAgo === null
                ? null
                : anchor -
                  habit.markedReadDaysAgo * DAY +
                  random.int(0, 4) * HOUR;
        const watermark =
            markTime === null
                ? null
                : (feedEntries
                      .filter((entry) => entry.created_at <= markTime)
                      .at(-1)?.id ?? null);
        const rules =
            feed.excludeTitle === undefined
                ? null
                : {
                      excludeTitle: [...feed.excludeTitle],
                      excludeContent: [],
                      excludeAuthor: [],
                  };
        const compiled = rules === null ? null : compileFilterRules(rules);

        subscriptions.push({
            user_id: user.id,
            feed_id: feedId,
            category_id: categoryId(feed.category),
            custom_feed_name: feed.customName ?? null,
            filter_rules_json:
                rules === null ? null : serializeFilterRules(rules),
            read_through_entry_id: watermark,
            created_at: subscribedAt,
            updated_at:
                markTime !== null && watermark !== null
                    ? markTime
                    : subscribedAt,
        });

        // People read in the evening and skip some weekends.
        const readTime = (createdAt: number): number => {
            let at =
                createdAt + Math.round((0.3 + random.exponential(9)) * HOUR);
            const weekday = new Date(at).getUTCDay();
            if ((weekday === 0 || weekday === 6) && random.chance(0.65)) {
                const toMonday = weekday === 6 ? 2 : 1;
                at =
                    dayStart(at) +
                    toMonday * DAY +
                    Math.round((7 + random.next() * 4) * HOUR);
            }
            return at;
        };

        for (const entry of feedEntries) {
            const content = contentByEntry.get(entry.id);
            if (
                compiled !== null &&
                matchesSubscriptionFilter(
                    {
                        title: entry.title,
                        author: entry.author,
                        contentHtml: content?.content_html ?? null,
                    },
                    compiled,
                )
            ) {
                interactions.push({
                    user_id: user.id,
                    feed_id: feedId,
                    entry_id: entry.id,
                    read_override: null,
                    read_changed_at: null,
                    starred_at: null,
                    archived_at: null,
                    filtered_at: entry.created_at,
                    created_at: entry.created_at,
                    updated_at: entry.created_at,
                });
                continue;
            }

            let readOverride: number | null = null;
            let readChangedAt: number | null = null;
            let readAt: number | null = null;
            if (
                watermark !== null &&
                markTime !== null &&
                entry.id <= watermark
            ) {
                readAt = Math.min(readTime(entry.created_at), markTime);
                recordActivity(feedId, readAt, 'marked_read_count');
                if (random.chance(0.03)) {
                    // Kept for later: read, then marked unread again.
                    readOverride = 0;
                    readChangedAt = Math.min(
                        latest,
                        markTime + Math.round(random.exponential(20) * HOUR),
                    );
                    recordActivity(
                        feedId,
                        readChangedAt,
                        'marked_unread_count',
                    );
                    readAt = null;
                }
            } else if (random.chance(habit.readShare)) {
                const at = readTime(entry.created_at);
                if (at <= latest) {
                    readOverride = 1;
                    readChangedAt = at;
                    readAt = at;
                    recordActivity(feedId, at, 'marked_read_count');
                }
            }

            let starredAt: number | null = null;
            if (random.chance(0.06)) {
                const at =
                    readAt ??
                    entry.created_at +
                        Math.round(random.exponential(12) * HOUR);
                if (at <= latest) {
                    starredAt = at;
                    recordActivity(feedId, at, 'saved_count');
                }
            } else if (random.chance(0.015)) {
                // Starred, then unstarred: shows in the charts only.
                const savedAt =
                    entry.created_at +
                    Math.round(random.exponential(12) * HOUR);
                const unsavedAt = savedAt + random.int(1, 96) * HOUR;
                if (unsavedAt <= latest) {
                    recordActivity(feedId, savedAt, 'saved_count');
                    recordActivity(feedId, unsavedAt, 'unsaved_count');
                }
            }
            let archivedAt: number | null = null;
            if (readAt !== null && random.chance(0.03)) {
                const at = readAt + random.int(1, 72) * HOUR;
                if (at <= latest) archivedAt = at;
            }

            if (
                readOverride === null &&
                starredAt === null &&
                archivedAt === null
            ) {
                continue;
            }
            const times = [readChangedAt, starredAt, archivedAt].filter(
                (value): value is number => value !== null,
            );
            interactions.push({
                user_id: user.id,
                feed_id: feedId,
                entry_id: entry.id,
                read_override: readOverride,
                read_changed_at: readChangedAt,
                starred_at: starredAt,
                archived_at: archivedAt,
                filtered_at: null,
                created_at: Math.min(...times),
                updated_at: Math.max(...times),
            });
        }
    });

    // App tokens ---------------------------------------------------------------
    const appTokenSecrets: { name: string; token: string }[] = [];
    const appTokens: AppTokenRow[] = APP_TOKENS.map((token) => {
        const bytes = new Uint8Array(32).map(() => userRandom.int(0, 255));
        const plaintext = base64Url(bytes);
        appTokenSecrets.push({ name: token.name, token: plaintext });
        return {
            id: nextId(),
            user_id: user.id,
            name: token.name,
            token_hash: sha256(plaintext),
            token_prefix: plaintext.slice(0, 10),
            scopes_json: JSON.stringify(token.scopes),
            fever_verifier_hash: token.scopes.includes('fever')
                ? sha256(md5Hex(`${user.username}:${plaintext}`))
                : null,
            last_used_at:
                token.lastUsedHoursAgo === null
                    ? null
                    : anchor - token.lastUsedHoursAgo * HOUR,
            expires_at: null,
            revoked_at: null,
            created_at: anchor - token.createdDaysAgo * DAY,
        };
    });

    // MCP -----------------------------------------------------------------------
    const connectedAt = anchor - MCP_CLIENT.connectedDaysAgo * DAY;
    const clientId = base64Url(
        new Uint8Array(12).map(() => userRandom.int(0, 255)),
    );
    const mcpConnection: McpConnectionRow = {
        id: nextId(),
        user_id: user.id,
        client_id: clientId,
        created_at: connectedAt,
        revoked_at: null,
    };
    const mcpGrant = {
        key: `grant:${user.id}:${MCP_CLIENT.grantId}`,
        value: JSON.stringify({
            id: MCP_CLIENT.grantId,
            clientId,
            userId: String(user.id),
            scope: MCP_CLIENT.scopes,
            metadata: {
                connectionId: mcpConnection.id,
                clientName: MCP_CLIENT.clientName,
                clientDomain: MCP_CLIENT.clientDomain,
            },
            // The OAuth library stores grant times in Unix seconds.
            createdAt: Math.floor(connectedAt / 1_000),
        }),
    };

    // OPML import ---------------------------------------------------------------
    const importCreatedAt = anchor - OPML_IMPORT.daysAgo * DAY - 30 * MINUTE;
    const importId = nextId();
    const categoryName = (key: CategoryKey) =>
        CATEGORIES.find((category) => category.key === key)?.name ?? key;
    const categoryByName = (name: string) =>
        CATEGORIES.find((category) => category.name === name)?.key ?? 'reading';
    type ItemDraft = Omit<
        OpmlItemRow,
        | 'id'
        | 'import_id'
        | 'user_id'
        | 'position'
        | 'operation_id'
        | 'job_id'
        | 'max_attempts'
        | 'started_at'
        | 'completed_at'
        | 'created_at'
        | 'updated_at'
    >;
    const itemDrafts: ItemDraft[] = [];
    FEEDS.forEach((feed, feedIndex) => {
        const succeeded = feed.subscribedDaysAgo === OPML_IMPORT.daysAgo;
        const skipped = (
            OPML_IMPORT.skippedSlugs as readonly string[]
        ).includes(feed.slug);
        if (!succeeded && !skipped) return;
        itemDrafts.push({
            title: feed.name,
            feed_url: feed.feedUrl,
            normalized_feed_url: feed.feedUrl,
            site_url: feed.siteUrl,
            category_path_json: JSON.stringify([categoryName(feed.category)]),
            state: succeeded ? 'succeeded' : 'skipped',
            attempt_count: succeeded ? 1 : 0,
            feed_id: feedIdOf(feedIndex),
            category_id: categoryId(feed.category),
            error_class: null,
            error_message: null,
        });
    });
    for (const failure of OPML_IMPORT.failures) {
        itemDrafts.push({
            title: failure.title,
            feed_url: failure.feedUrl,
            normalized_feed_url: failure.feedUrl,
            site_url: failure.siteUrl,
            category_path_json: JSON.stringify([failure.category]),
            state: 'failed',
            attempt_count: 1,
            feed_id: null,
            category_id: categoryId(categoryByName(failure.category)),
            error_class: failure.errorClass,
            error_message: failure.errorMessage,
        });
    }
    const importRandom = makeRandom(`opml:${user.id}`);
    const orderedItems = importRandom.shuffle(itemDrafts);
    const opmlItems: OpmlItemRow[] = orderedItems.map((item, position) => {
        const startedAt = importCreatedAt + (position + 1) * 2_000;
        return {
            ...item,
            id: nextId(),
            import_id: importId,
            user_id: user.id,
            position,
            operation_id: `seed-opml-${user.id}-${position}`,
            job_id: null,
            max_attempts: OPML_ITEM_MAX_ATTEMPTS,
            started_at: startedAt,
            completed_at: startedAt + importRandom.int(300, 4_000),
            created_at: importCreatedAt,
            updated_at: startedAt + 5_000,
        };
    });
    const importCompletedAt = Math.max(
        ...opmlItems.map((item) => item.completed_at),
    );
    const countState = (state: OpmlItemRow['state']) =>
        opmlItems.filter((item) => item.state === state).length;
    const opmlImport: OpmlImportRow = {
        id: importId,
        user_id: user.id,
        source_filename: OPML_IMPORT.sourceFilename,
        state: 'completed',
        total_items: opmlItems.length,
        succeeded_items: countState('succeeded'),
        failed_items: countState('failed'),
        skipped_items: countState('skipped'),
        started_at: importCreatedAt + 1_000,
        completed_at: importCompletedAt,
        created_at: importCreatedAt,
        updated_at: importCompletedAt,
    };

    const fabricatedFeedUrls = FEEDS.filter(isFabricated).flatMap((feed) =>
        feed.scenario.kind === 'moved'
            ? [feed.feedUrl, feed.scenario.movedTo]
            : [feed.feedUrl],
    );

    return {
        input,
        fabricatedFeedUrls,
        categories,
        feeds,
        faviconAssets,
        realFeedUrls,
        entries,
        entryContents,
        entrySearch,
        feedRefreshes,
        dailyRefreshes: [...dailyRefreshMap.values()],
        subscriptions,
        interactions,
        dailyActivity: [...activity.values()],
        appTokens,
        appTokenSecrets,
        mcpEnabledAt: connectedAt - HOUR,
        mcpConnection,
        mcpGrant,
        opmlImport,
        opmlItems,
    };
};
