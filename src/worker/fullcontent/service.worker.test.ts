import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { SummaryConfig } from '../summaries/config';
import { buildService } from '../test/services';
import { FullContentFetchError } from './errors';
import type { ArticlePageFetcher } from './fetch';
import { FullContent, type FullContentOptions } from './service';
import type { FullContentStore, StoredFullContent } from './store';

const USER = 8_810_001;
const ENTRY = 8_840_001;
// The same feed's entry without an article link.
const ENTRY_WITHOUT_URL = 8_840_002;

const enabledSummaryConfig: SummaryConfig = {
    enabled: true,
    gatewayName: 'larafeed',
    model: '@cf/test/model',
    promptVersion: 'entry-summary-v1',
};

const paragraphs = Array.from(
    { length: 12 },
    (_, index) =>
        `<p>Paragraph ${index + 1}: enough repeated readable text for the ` +
        'extractor to accept this article as the main page content.</p>',
).join('\n');

const articlePage = `<!doctype html><html>
<head><title>Page</title></head>
<body>
<nav><a href="/">Home</a></nav>
<article><h1>Title</h1>${paragraphs}</article>
<footer>Footer noise.</footer>
</body></html>`;

beforeAll(async () => {
    const now = 1_760_000_000_000;
    const feed = 8_820_001;
    const category = 8_830_001;
    await env.DB.batch([
        env.DB.prepare(
            `INSERT INTO users (id, webauthn_user_handle, username, email,
                display_name, created_at, updated_at)
             VALUES (?, ?, 'full-content', 'full-content@example.test',
                'Reader', ?, ?)`,
        ).bind(USER, new Uint8Array(32).fill(9), now, now),
        env.DB.prepare(
            `INSERT INTO feeds (id, name, feed_url, next_refresh_at,
                created_at, updated_at)
             VALUES (?, 'Feed', 'https://example.test/full.xml', ?, ?, ?)`,
        ).bind(feed, now, now, now),
        env.DB.prepare(
            `INSERT INTO subscription_categories (id, user_id, name,
                created_at, updated_at)
             VALUES (?, ?, 'Articles', ?, ?)`,
        ).bind(category, USER, now, now),
        env.DB.prepare(
            `INSERT INTO feed_subscriptions (user_id, feed_id, category_id,
                created_at, updated_at)
             VALUES (?, ?, ?, ?, ?)`,
        ).bind(USER, feed, category, now, now),
        ...[
            [ENTRY, 'https://example.test/article'],
            [ENTRY_WITHOUT_URL, null],
        ].map(([id, url]) =>
            env.DB.prepare(
                `INSERT INTO entries (id, feed_id, deduplication_key, title,
                    url, published_at, content_status, created_at, updated_at)
                 VALUES (?, ?, ?, 'Title', ?, ?, 'oversized', ?, ?)`,
            ).bind(
                id,
                feed,
                new Uint8Array(32).fill(Number(id) % 251),
                url,
                now,
                now,
                now,
            ),
        ),
    ]);
});

const makeMemoryStore = (): FullContentStore & {
    readonly records: Map<number, StoredFullContent>;
} => {
    const records = new Map<number, StoredFullContent>();
    return {
        records,
        load: (entryId) => Effect.succeed(records.get(entryId) ?? null),
        save: (record) =>
            Effect.sync(() => {
                records.set(record.entryId, record);
            }),
    };
};

const fetchPageOk: ArticlePageFetcher = () =>
    Effect.succeed({
        html: articlePage,
        finalUrl: new URL('https://example.test/article'),
    });

const makeService = (overrides: Partial<FullContentOptions> = {}) =>
    buildService(
        FullContent.make({
            enabled: true,
            summaryConfig: enabledSummaryConfig,
            store: makeMemoryStore(),
            fetchPage: fetchPageOk,
            limiter: { limit: () => Promise.resolve({ success: true }) },
            rewriteImages: (_entryId, html) => Promise.resolve(html),
            ...overrides,
        }),
    );

describe('full content service', () => {
    it('returns null when nothing is cached', async () => {
        const response = await Effect.runPromise(
            makeService().get(USER, ENTRY),
        );
        expect(response.fullContent).toBeNull();
    });

    it('fetches, extracts, sanitizes, and stores the article', async () => {
        const store = makeMemoryStore();
        const service = makeService({ store });
        const response = await Effect.runPromise(
            service.fetchContent(USER, ENTRY),
        );

        expect(response.fullContent).not.toBeNull();
        expect(response.fullContent?.html).toContain('Paragraph 1');
        expect(response.fullContent?.html).not.toContain('Footer noise');
        expect(response.fullContent?.sourceUrl).toBe(
            'https://example.test/article',
        );
        expect(store.records.get(ENTRY)?.summary).toBeNull();
    });

    it('returns the cached record without fetching again', async () => {
        const store = makeMemoryStore();
        const fetchPage = vi.fn(fetchPageOk);
        const service = makeService({ store, fetchPage });

        await Effect.runPromise(service.fetchContent(USER, ENTRY));
        await Effect.runPromise(service.fetchContent(USER, ENTRY));
        expect(fetchPage).toHaveBeenCalledTimes(1);
    });

    it('fails when the entry has no source URL', async () => {
        const error = await Effect.runPromise(
            Effect.flip(makeService().fetchContent(USER, ENTRY_WITHOUT_URL)),
        );
        expect(error).toMatchObject({ _tag: 'FullContentSourceMissing' });
    });

    it('propagates fetch failures', async () => {
        const service = makeService({
            fetchPage: () =>
                Effect.fail(new FullContentFetchError({ kind: 'timeout' })),
        });
        const error = await Effect.runPromise(
            Effect.flip(service.fetchContent(USER, ENTRY)),
        );
        expect(error).toMatchObject({
            _tag: 'FullContentFetchError',
            kind: 'timeout',
        });
    });

    it('fails extraction on empty pages', async () => {
        const service = makeService({
            fetchPage: () =>
                Effect.succeed({
                    html: '<html><body></body></html>',
                    finalUrl: new URL('https://example.test/article'),
                }),
        });
        const error = await Effect.runPromise(
            Effect.flip(service.fetchContent(USER, ENTRY)),
        );
        expect(error).toMatchObject({ _tag: 'FullContentExtractError' });
    });

    it('fails when the feature is disabled', async () => {
        const service = makeService({ enabled: false });
        const error = await Effect.runPromise(
            Effect.flip(service.fetchContent(USER, ENTRY)),
        );
        expect(error).toMatchObject({ _tag: 'FullContentDisabled' });
    });

    it('summarizes fetched content and stores the summary', async () => {
        const store = makeMemoryStore();
        const generate = vi.fn(
            (_input: { title: string; articleText: string }) =>
                Effect.succeed('<p><strong>Summary.</strong></p>'),
        );
        const service = makeService({
            store,
            provider: { generate },
        });

        await Effect.runPromise(service.fetchContent(USER, ENTRY));
        const response = await Effect.runPromise(
            service.summarize(USER, ENTRY),
        );

        expect(generate).toHaveBeenCalledTimes(1);
        expect(generate.mock.calls[0]?.[0]).toMatchObject({ title: 'Title' });
        expect(response.fullContent?.summary).toMatchObject({
            html: '<p><strong>Summary.</strong></p>',
            model: '@cf/test/model',
            promptVersion: 'entry-summary-v1',
        });
        expect(store.records.get(ENTRY)?.summary?.html).toBe(
            '<p><strong>Summary.</strong></p>',
        );
    });

    it('returns the cached summary without regenerating', async () => {
        const store = makeMemoryStore();
        const generate = vi.fn(() => Effect.succeed('<p>Summary.</p>'));
        const service = makeService({ store, provider: { generate } });

        await Effect.runPromise(service.fetchContent(USER, ENTRY));
        await Effect.runPromise(service.summarize(USER, ENTRY));
        await Effect.runPromise(service.summarize(USER, ENTRY));
        expect(generate).toHaveBeenCalledTimes(1);
    });

    it('requires fetched content before summarizing', async () => {
        const service = makeService({
            provider: { generate: () => Effect.succeed('<p>x</p>') },
        });
        const error = await Effect.runPromise(
            Effect.flip(service.summarize(USER, ENTRY)),
        );
        expect(error).toMatchObject({ _tag: 'FullContentUnavailable' });
    });

    it('fails for an entry the user is not subscribed to', async () => {
        const error = await Effect.runPromise(
            Effect.flip(makeService().fetchContent(USER + 1, ENTRY)),
        );
        expect(error).toMatchObject({ _tag: 'NotFound' });
    });

    it('rate limits fetches per user', async () => {
        const limit = vi.fn(() => Promise.resolve({ success: false }));
        const error = await Effect.runPromise(
            Effect.flip(makeService({ limiter: { limit } }).limit(USER)),
        );
        expect(error).toMatchObject({ _tag: 'RateLimited' });
        expect(limit).toHaveBeenCalledWith({ key: `full-content:${USER}` });
    });

    it('fails summarize when AI summaries are disabled', async () => {
        const service = makeService({
            summaryConfig: {
                enabled: false,
                promptVersion: 'entry-summary-v1',
            },
        });
        const error = await Effect.runPromise(
            Effect.flip(service.summarize(USER, ENTRY)),
        );
        expect(error).toMatchObject({ _tag: 'FullContentSummaryDisabled' });
    });
});
