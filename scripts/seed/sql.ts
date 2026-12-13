/*
 * Builds ordered statements for local D1.
 *
 * The seed first deletes the target user's reader data, then inserts the
 * plan. It never touches users (except turning MCP access on), passkeys,
 * sessions, access links, or security events.
 *
 * Counters are left to the triggers from migration 0029: entries are
 * inserted before subscriptions, so feeds.entry_count and
 * feed_subscriptions.read_through_count come out exact. Entry and feed IDs
 * come from the plan; the ID sequence triggers move past them.
 */

import type { SeedPlan, SqlValue } from './plan';

/** D1 rejects statements over 100 KB. */
const MAX_STATEMENT_BYTES = 90_000;

export const sqlValue = (value: SqlValue): string => {
    if (value === null) return 'NULL';
    if (typeof value === 'number') {
        if (!Number.isSafeInteger(value)) {
            throw new Error(`Not a safe integer: ${value}`);
        }
        return String(value);
    }
    if (typeof value === 'string') return `'${value.replaceAll("'", "''")}'`;
    return `X'${Buffer.from(value).toString('hex')}'`;
};

/** Multi-row INSERT statements, split to stay under the D1 size limit. */
export const insertStatements = <Row extends Record<string, SqlValue>>(
    table: string,
    rows: readonly Row[],
    suffix = '',
): string[] => {
    const first = rows[0];
    if (first === undefined) return [];
    const columns = Object.keys(first);
    const head = `INSERT INTO ${table} (${columns.join(', ')}) VALUES\n`;
    const statements: string[] = [];
    let values: string[] = [];
    let size = head.length;
    const flush = () => {
        if (values.length === 0) return;
        statements.push(`${head}${values.join(',\n')}${suffix}`);
        values = [];
        size = head.length;
    };
    for (const row of rows) {
        const tuple = `(${columns.map((column) => sqlValue(row[column] ?? null)).join(', ')})`;
        if (size + Buffer.byteLength(tuple) > MAX_STATEMENT_BYTES) flush();
        values.push(tuple);
        size += Buffer.byteLength(tuple) + 2;
    }
    flush();
    return statements;
};

const list = (values: readonly SqlValue[]): string =>
    values.map(sqlValue).join(', ');

/** Deletes the user's reader data and the feeds only they follow. */
export const resetStatements = (
    userId: number,
    fabricatedFeedUrls: readonly string[],
    faviconHashes: readonly string[],
): string[] => {
    const user = sqlValue(userId);
    return [
        // Imports first: their items reference the user's categories.
        `DELETE FROM opml_imports WHERE user_id = ${user}`,
        // Seeded feeds, whoever follows them, and feeds only this user
        // follows. The cascade removes entries, contents, search rows,
        // interactions, subscriptions, history, and chart rows; the 0029
        // triggers keep the counters of the remaining rows exact.
        `DELETE FROM feeds WHERE feed_url IN (${list(fabricatedFeedUrls)})
            OR (id IN (SELECT feed_id FROM feed_subscriptions WHERE user_id = ${user})
                AND NOT EXISTS (
                    SELECT 1 FROM feed_subscriptions other
                    WHERE other.feed_id = feeds.id AND other.user_id <> ${user}))`,
        // Favicons the seed stores, once no remaining feed uses them.
        `DELETE FROM favicon_svg_assets WHERE hash IN (${list(faviconHashes)})
            AND NOT EXISTS (
                SELECT 1 FROM feeds WHERE feeds.favicon_asset_hash = favicon_svg_assets.hash)`,
        // Subscriptions to feeds other users still follow.
        `DELETE FROM entry_interactions WHERE user_id = ${user}`,
        `DELETE FROM chart_daily_activity WHERE user_id = ${user}`,
        `DELETE FROM feed_subscriptions WHERE user_id = ${user}`,
        `DELETE FROM subscription_categories WHERE user_id = ${user}`,
        `DELETE FROM entry_summaries WHERE requested_by_user_id = ${user}`,
        `DELETE FROM app_tokens WHERE user_id = ${user}`,
        `DELETE FROM mcp_connections WHERE user_id = ${user}`,
    ];
};

/** The SQL statements of the seed, reset included, in execution order. */
export const seedStatements = (plan: SeedPlan): string[] => {
    const userId = plan.input.user.id;
    const fabricatedFeeds = plan.feeds.filter(
        (feed) => !plan.realFeedUrls.has(feed.id),
    );
    const realFeeds = plan.feeds.filter((feed) =>
        plan.realFeedUrls.has(feed.id),
    );
    const ownSubscriptions = plan.subscriptions.filter(
        (subscription) => !plan.realFeedUrls.has(subscription.feed_id),
    );
    // Another user may already follow a real feed. Keep that row and
    // subscribe to it by URL.
    const realSubscriptions = plan.subscriptions.flatMap((subscription) => {
        const url = plan.realFeedUrls.get(subscription.feed_id);
        if (url === undefined) return [];
        return [
            `INSERT INTO feed_subscriptions
                (user_id, feed_id, category_id, created_at, updated_at)
            SELECT ${list([userId])}, id, ${list([
                subscription.category_id,
                subscription.created_at,
                subscription.updated_at,
            ])}
            FROM feeds WHERE feed_url = ${sqlValue(url)}`,
        ];
    });

    return [
        ...resetStatements(
            userId,
            plan.fabricatedFeedUrls,
            plan.faviconAssets.map((asset) => asset.hash),
        ),
        ...insertStatements(
            'favicon_svg_assets',
            plan.faviconAssets,
            '\nON CONFLICT(hash) DO NOTHING',
        ),
        ...insertStatements('feeds', fabricatedFeeds),
        ...insertStatements('feeds', realFeeds, '\nON CONFLICT DO NOTHING'),
        // A real feed another user follows keeps its row. Without a stored
        // favicon, make it due for the favicon refresh job.
        `UPDATE feeds SET favicon_updated_at = NULL
            WHERE feed_url IN (${list([...plan.realFeedUrls.values()])})
              AND favicon_asset_hash IS NULL`,
        ...insertStatements('entries', plan.entries),
        ...insertStatements('entry_contents', plan.entryContents),
        // The scheduled indexer would add these rows later. Adding them now
        // makes seeded entries searchable at once; search_indexed_at is
        // already stamped on the entries.
        ...insertStatements('entry_search', plan.entrySearch),
        ...insertStatements('feed_refreshes', plan.feedRefreshes),
        ...insertStatements('chart_daily_refreshes', plan.dailyRefreshes),
        ...insertStatements('subscription_categories', plan.categories),
        ...insertStatements('feed_subscriptions', ownSubscriptions),
        ...realSubscriptions,
        ...insertStatements('entry_interactions', plan.interactions),
        ...insertStatements('chart_daily_activity', plan.dailyActivity),
        ...insertStatements('app_tokens', plan.appTokens),
        `UPDATE users SET mcp_enabled_at = COALESCE(mcp_enabled_at, ${sqlValue(
            plan.mcpEnabledAt,
        )}) WHERE id = ${sqlValue(userId)}`,
        ...insertStatements('mcp_connections', [plan.mcpConnection]),
        ...insertStatements('opml_imports', [plan.opmlImport]),
        ...insertStatements('opml_import_items', plan.opmlItems),
    ];
};

// cf d1 raw takes JSON in one argument. Stay below Linux's 128 KiB
// per-argument limit, counting JSON escaping and UTF-8 bytes.
export const seedBatches = (statements: readonly string[]): string[][] => {
    const batches: string[][] = [];
    let batch: string[] = [];
    let bytes = 2;
    for (const sql of statements) {
        const size = Buffer.byteLength(JSON.stringify({ sql })) + 1;
        if (size + 2 > 120_000)
            throw new Error('Seed statement too large for cf');
        if (bytes + size > 120_000) {
            batches.push(batch);
            batch = [];
            bytes = 2;
        }
        batch.push(sql);
        bytes += size;
    }
    if (batch.length) batches.push(batch);
    return batches;
};
