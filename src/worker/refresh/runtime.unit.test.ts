import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it } from 'vitest';

import {
    makeRefreshProcessor,
    parseRefreshRuntimeConfig,
    resolveFeedFaviconUrl,
    startRefreshes,
} from './runtime';
import type { FeedRefreshInput } from './types';

/** Runs the processor as a Promise, with Effect's clock stopped. */
const processorWith = (options: { readonly fetch: typeof fetch }) => {
    const processor = makeRefreshProcessor(options);
    return (feed: FeedRefreshInput) =>
        Effect.runPromise(
            TestClock.setTime(1_900_000_000_000).pipe(
                Effect.andThen(processor(feed)),
                Effect.provide(TestClock.layer()),
            ),
        );
};

const input = {
    feedId: 2,
    slot: 1_800_000_000_000,
    feedUrl: 'https://feeds.example.test/rss.xml',
    siteUrl: 'https://stored.example.test/path',
    etag: null,
    lastModified: null,
    subscriptionFilters: [],
};

describe('refresh runtime adapter', () => {
    it('maps sanitized feed output into bounded persistence input', async () => {
        const processor = processorWith({
            fetch: async () =>
                new Response(
                    `<rss><channel><title>Example</title><link>https://example.test</link><ttl>120</ttl>
                    <item><guid>entry-1</guid><title>One</title>
                    <description><![CDATA[<p>Hello</p><script>alert(1)</script>]]></description>
                    </item></channel></rss>`,
                    {
                        headers: {
                            'cache-control': 'max-age=3600',
                            'content-type': 'application/rss+xml',
                            etag: '"v2"',
                        },
                    },
                ),
        });

        const result = await processor(input);

        expect(result).toMatchObject({
            type: 'success',
            etag: '"v2"',
            feedName: 'Example',
            siteUrl: 'https://example.test/',
            faviconUrl: 'https://example.test/favicon.ico',
            publisherRefreshIntervalMs: 2 * 60 * 60_000,
            entries: [
                {
                    sourceId: 'entry-1',
                    title: 'One',
                    content: { type: 'stored', html: '<p>Hello</p>' },
                },
            ],
        });
        if (result.type === 'success') {
            const entry = result.entries[0];
            expect(entry?.deduplicationKey).toHaveLength(32);
            expect(
                entry?.content.type === 'stored'
                    ? entry.content.hash
                    : new Uint8Array(),
            ).toHaveLength(32);
        }
    });

    it('evaluates subscription filters without writing nonmatches', async () => {
        const result = await processorWith({
            fetch: async () =>
                new Response(
                    `<rss><channel><title>Example</title>
                    <item><guid>entry-1</guid><title>Sponsored story</title></item>
                    <item><guid>entry-2</guid><title>Ordinary story</title></item>
                    </channel></rss>`,
                    { headers: { 'content-type': 'application/rss+xml' } },
                ),
        })({
            ...input,
            subscriptionFilters: [
                {
                    userId: 7,
                    filterRevision: 3,
                    rules: {
                        excludeTitle: ['sponsor'],
                        excludeContent: [],
                        excludeAuthor: [],
                    },
                },
            ],
        });

        expect(result).toMatchObject({
            type: 'success',
            entries: [
                { sourceId: 'entry-2', filteredUserIds: [] },
                { sourceId: 'entry-1', filteredUserIds: [7] },
            ],
        });
    });

    it('uses the stored site when refreshed metadata omits site and icon links', async () => {
        const result = await processorWith({
            fetch: async () =>
                new Response(
                    '<rss><channel><title>Example</title></channel></rss>',
                    {
                        headers: { 'content-type': 'application/rss+xml' },
                    },
                ),
        })(input);

        expect(result).toMatchObject({
            type: 'success',
            siteUrl: 'https://stored.example.test/path',
            faviconUrl: 'https://stored.example.test/favicon.ico',
        });
    });

    it('prefers safe icon metadata and derives only same-origin fallbacks', () => {
        expect(
            resolveFeedFaviconUrl(
                'https://cdn.example.test/icon.png',
                'https://example.test/articles?view=all',
            ),
        ).toBe('https://cdn.example.test/icon.png');
        expect(
            resolveFeedFaviconUrl(
                'http://127.0.0.1/private.png',
                'https://example.test/articles?view=all',
            ),
        ).toBe('https://example.test/favicon.ico');
        expect(
            resolveFeedFaviconUrl(null, 'https://example.test:8443/site'),
        ).toBeNull();
    });

    it('retries missing responses as gone candidates without provider details', async () => {
        const processor = processorWith({
            fetch: async () => new Response('gone', { status: 410 }),
        });

        await expect(processor(input)).resolves.toEqual({
            type: 'failure',
            retryable: true,
            markGone: true,
            errorClass: 'FeedHttpError',
            errorMessage: 'Feed returned HTTP 410',
            httpStatus: 410,
            durationMs: 0,
            movedToUrl: null,
        });
    });

    it('finds the new feed a site advertises after the old URL returns 404', async () => {
        const requested: string[] = [];
        const processor = processorWith({
            fetch: async (request) => {
                const url = new Request(request).url;
                requested.push(url);
                if (url === 'https://stored.example.test/path') {
                    return new Response(
                        `<html><head>
                        <link rel="alternate" type="application/rss+xml" href="/rss.xml">
                        <link rel="alternate" type="application/rss+xml" href="https://stored.example.test/feed.xml">
                        </head></html>`,
                        { headers: { 'content-type': 'text/html' } },
                    );
                }
                if (url === 'https://stored.example.test/feed.xml') {
                    return new Response(
                        '<rss><channel><title>Moved</title><item><guid>1</guid><title>One</title></item></channel></rss>',
                        { headers: { 'content-type': 'application/rss+xml' } },
                    );
                }
                return new Response('missing', { status: 404 });
            },
        });

        await expect(processor(input)).resolves.toMatchObject({
            type: 'failure',
            markGone: true,
            httpStatus: 404,
            movedToUrl: 'https://stored.example.test/feed.xml',
        });
        expect(requested[0]).toBe(input.feedUrl);
    });

    it('does not offer the same feed URL as the move target', async () => {
        const processor = processorWith({
            fetch: async (request) => {
                const url = new Request(request).url;
                if (url === 'https://stored.example.test/path') {
                    return new Response(
                        `<html><head><link rel="alternate" type="application/rss+xml" href="${input.feedUrl}"></head></html>`,
                        { headers: { 'content-type': 'text/html' } },
                    );
                }
                return new Response('missing', { status: 404 });
            },
        });

        await expect(processor(input)).resolves.toMatchObject({
            markGone: true,
            movedToUrl: null,
        });
    });

    it('does not look for a moved feed after other errors', async () => {
        let requests = 0;
        const processor = processorWith({
            fetch: async () => {
                requests += 1;
                return new Response('busy', { status: 503 });
            },
        });

        const result = await processor(input);

        expect(result).toMatchObject({ type: 'failure', httpStatus: 503 });
        expect(result).not.toHaveProperty('movedToUrl');
        expect(requests).toBe(1);
    });

    it('explains a web page served at the feed URL and looks for a move', async () => {
        const processor = processorWith({
            fetch: async (request) => {
                const url = new Request(request).url;
                if (url === 'https://stored.example.test/feed.xml') {
                    return new Response(
                        '<rss><channel><title>Moved</title><item><guid>1</guid><title>One</title></item></channel></rss>',
                        { headers: { 'content-type': 'application/rss+xml' } },
                    );
                }
                // The old feed URL now serves the site's home page.
                return new Response(
                    `<!DOCTYPE html><html><head>
                    <link rel="alternate" type="application/rss+xml" href="https://stored.example.test/feed.xml">
                    </head></html>`,
                    { headers: { 'content-type': 'text/html' } },
                );
            },
        });

        const result = await processor(input);

        expect(result).toMatchObject({
            type: 'failure',
            errorClass: 'FeedParseError',
            errorMessage:
                'Feed URL returned a web page instead of a feed. The site may block automated readers, or the feed may have moved.',
            movedToUrl: 'https://stored.example.test/feed.xml',
        });
        expect(result).not.toHaveProperty('markGone');
    });

    it('stores readable messages for parse and network failures', async () => {
        const failWith = (fetch: () => Promise<Response>) =>
            processorWith({ fetch })(input);

        await expect(
            failWith(async () => new Response('<rss><channel>')),
        ).resolves.toMatchObject({ errorMessage: 'Feed is not valid XML' });
        await expect(
            failWith(async () => {
                throw new TypeError('connection reset');
            }),
        ).resolves.toMatchObject({
            errorClass: 'FeedNetworkError',
            errorMessage: 'Could not connect to the feed server',
        });
    });

    it('parses strict rollout controls', () => {
        const env = {
            REFRESH_SCHEDULER_ENABLED: 'false',
            REFRESH_DUE_LIMIT: '12',
        } as unknown as Env;

        expect(parseRefreshRuntimeConfig(env)).toEqual({
            schedulerEnabled: false,
            dueLimit: 12,
        });
        expect(() =>
            parseRefreshRuntimeConfig({
                ...env,
                REFRESH_DUE_LIMIT: '101',
            }),
        ).toThrow('REFRESH_DUE_LIMIT');
    });

    it('counts an instance ID that already exists as started, and fails on other errors', async () => {
        const created: string[] = [];
        const workflow = {
            create: async (options?: { id?: string }) => {
                const id = options?.id ?? '';
                if (id === 'refresh-existing') {
                    // The message production Workflows throw.
                    throw new Error(
                        'Instance with id refresh-existing already exists (instance.already_exists)',
                    );
                }
                if (id === 'refresh-broken') throw new Error('internal error');
                created.push(id);
                return {} as WorkflowInstance;
            },
        };
        const start = startRefreshes(workflow);
        const target = { feedId: 1, slot: 1 };

        await expect(
            Effect.runPromise(
                start([
                    { id: 'refresh-new', target },
                    { id: 'refresh-existing', target },
                ]),
            ),
        ).resolves.toEqual({ started: 1 });
        expect(created).toEqual(['refresh-new']);
        await expect(
            Effect.runPromise(start([{ id: 'refresh-broken', target }])),
        ).rejects.toMatchObject({ _tag: 'RefreshUnavailable' });
    });
});
