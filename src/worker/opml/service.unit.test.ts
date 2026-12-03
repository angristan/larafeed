import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { FeedHttpError, FeedParseError } from '../feeds/errors';
import { parseOpml } from './parser';
import { OpmlRepository } from './repository';
import { Opml, type OpmlOptions } from './service';

type Repository = OpmlRepository['Service'];

const unused = () => Effect.die('unexpected repository call');
const repositoryStub = (overrides: Partial<Repository>): Repository =>
    ({
        createImport: unused,
        listImports: unused,
        getImport: unused,
        exportSubscriptions: unused,
        leaseOutbox: unused,
        markDispatchedBatch: unused,
        releaseOutboxBatch: unused,
        claimJob: unused,
        completeItem: unused,
        recordFailure: unused,
        recoverStaleJobs: unused,
        recoverActiveImports: unused,
        ...overrides,
    }) as Repository;

/** Runs `use` against the OPML service at time 1000. */
const withOpml = <A, E>(
    repository: Partial<Repository>,
    options: Partial<OpmlOptions>,
    use: (opml: Opml['Service']) => Effect.Effect<A, E>,
) =>
    Effect.runPromise(
        Effect.gen(function* () {
            yield* TestClock.setTime(1_000);
            return yield* use(yield* Opml);
        }).pipe(
            Effect.provide(
                Opml.layer({
                    sendBatch: async () => undefined,
                    discoverFeed: () => Effect.die('unexpected discovery'),
                    rateLimiter: {
                        limit: async () => ({ success: true }),
                    },
                    importEnabled: true,
                    ...options,
                }),
            ),
            Effect.provideService(OpmlRepository, repositoryStub(repository)),
            Effect.provide(TestClock.layer()),
        ),
    );

const claimed = (claim: {
    readonly operationId: string;
    readonly title: string | null;
    readonly customTitle: string | null;
    readonly feedUrl: string;
    readonly siteUrl: string | null;
    readonly categoryPath: readonly string[];
}) =>
    Effect.succeed({
        type: 'claimed' as const,
        claim: {
            itemId: 1,
            importId: 2,
            userId: 3,
            jobId: 4,
            normalizedFeedUrl: claim.feedUrl,
            attemptCount: 1,
            maxAttempts: 5,
            leaseOwner: 'consumer',
            leaseExpiresAt: 6_000,
            ...claim,
        },
    });

const discovered = (feed: {
    readonly finalUrl: string;
    readonly title: string;
    readonly faviconUrl: string | null;
}) =>
    Effect.succeed({
        kind: 'updated' as const,
        finalUrl: feed.finalUrl,
        etag: null,
        lastModified: null,
        httpStatus: 200,
        feed: {
            title: feed.title,
            description: null,
            siteUrl: 'https://site.example.test/',
            faviconUrl: feed.faviconUrl,
            sourceUpdatedAt: null,
        },
        entries: [],
    });

describe('OPML service', () => {
    it('dispatches only operation IDs for one import in bounded batches', async () => {
        const leased = Array.from({ length: 105 }, (_, index) => ({
            id: index + 1,
            jobId: index + 1_000,
            operationId: `opml-operation-${index}`,
            attemptCount: 0,
            leaseOwner: 'opml-outbox:owner',
            leaseExpiresAt: 61_000,
        }));
        const sendBatch = vi.fn(
            (_messages: readonly { readonly operationId: string }[]) =>
                Promise.resolve(),
        );
        const markDispatchedBatch = vi.fn(() => Effect.succeed(undefined));
        const leaseOutbox = vi.fn(() => Effect.succeed(leased));

        await expect(
            withOpml(
                { leaseOutbox, markDispatchedBatch },
                { sendBatch },
                (opml) => opml.dispatchOutbox(105, 42),
            ),
        ).resolves.toEqual({
            leased: 105,
            sent: 105,
            released: 0,
            ambiguous: 0,
        });
        expect(leaseOutbox).toHaveBeenCalledWith(
            expect.objectContaining({ limit: 105, importId: 42 }),
        );
        expect(
            sendBatch.mock.calls.map(([messages]) => messages.length),
        ).toEqual([50, 50, 5]);
        expect(sendBatch.mock.calls.flatMap(([messages]) => messages)).toEqual(
            leased.map((message) => ({
                operationId: message.operationId,
            })),
        );
        expect(Object.keys(sendBatch.mock.calls[0]?.[0]?.[0] ?? {})).toEqual([
            'operationId',
        ]);
        expect(markDispatchedBatch).toHaveBeenCalledTimes(3);
    });

    it('terminally fails a private normalized feed URL', async () => {
        const recordFailure = vi.fn(() =>
            Effect.succeed({ terminal: true, availableAt: null }),
        );
        const claimJob = () =>
            claimed({
                operationId: 'private-url',
                title: null,
                customTitle: null,
                feedUrl: 'http://127.0.0.1/rss',
                siteUrl: null,
                categoryPath: [],
            });

        await expect(
            withOpml({ claimJob, recordFailure }, {}, (opml) =>
                opml.processQueueMessage(
                    { operationId: 'private-url' },
                    'consumer',
                ),
            ),
        ).resolves.toEqual({ action: 'dead', reason: 'terminal_failure' });
        expect(recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                retryable: false,
                errorClass: 'FeedPolicyError',
                errorMessage: 'forbidden_ip_address',
            }),
        );
    });

    it('persists initial discovery without creating refresh work', async () => {
        const completeItem = vi.fn(() =>
            Effect.succeed({ state: 'succeeded' as const }),
        );
        const claimJob = () =>
            claimed({
                operationId: 'verified-feed',
                title: 'Fallback title',
                customTitle: 'Custom title',
                feedUrl: 'https://site.example.test/',
                siteUrl: null,
                categoryPath: ['Tech'],
            });
        const generatedIds = [10, 11];

        await expect(
            withOpml(
                { claimJob, completeItem },
                {
                    generateId: () =>
                        Effect.succeed(generatedIds.shift() ?? Number.NaN),
                    discoverFeed: () =>
                        discovered({
                            finalUrl: 'https://site.example.test/feed.xml',
                            title: 'Discovered feed',
                            faviconUrl: 'https://site.example.test/favicon.ico',
                        }),
                },
                (opml) =>
                    opml.processQueueMessage(
                        { operationId: 'verified-feed' },
                        'consumer',
                    ),
            ),
        ).resolves.toEqual({ action: 'ack', reason: 'succeeded' });
        expect(completeItem).toHaveBeenCalledWith(
            expect.objectContaining({
                categoryId: 10,
                historyId: 11,
                feedUrl: 'https://site.example.test/feed.xml',
                feedName: 'Discovered feed',
                categoryName: 'Tech',
                siteUrl: 'https://site.example.test/',
                faviconUrl: 'https://site.example.test/favicon.ico',
                entries: [],
                publisherRefreshIntervalMs: null,
                nextRefreshAt: 1_801_000,
            }),
        );
    });

    it('recovers an unavailable xmlUrl through its distinct htmlUrl', async () => {
        const completeItem = vi.fn(() =>
            Effect.succeed({ state: 'succeeded' as const }),
        );
        const discoverFeed = vi
            .fn<OpmlOptions['discoverFeed']>()
            .mockReturnValueOnce(
                Effect.fail(
                    new FeedHttpError({ status: 404, retryable: false }),
                ),
            )
            .mockReturnValueOnce(
                discovered({
                    finalUrl: 'https://site.example.test/index.xml',
                    title: 'Recovered feed',
                    faviconUrl: null,
                }),
            );
        const claimJob = () =>
            claimed({
                operationId: 'stale-feed-url',
                title: null,
                customTitle: null,
                feedUrl: 'https://feed.example.test/old.xml',
                siteUrl: 'https://site.example.test/',
                categoryPath: [],
            });
        const ids = [20, 21];

        await expect(
            withOpml(
                { claimJob, completeItem },
                {
                    generateId: () => Effect.succeed(ids.shift() ?? Number.NaN),
                    discoverFeed,
                },
                (opml) =>
                    opml.processQueueMessage(
                        { operationId: 'stale-feed-url' },
                        'consumer',
                    ),
            ),
        ).resolves.toEqual({ action: 'ack', reason: 'succeeded' });
        expect(discoverFeed.mock.calls.map(([url]) => url)).toEqual([
            'https://feed.example.test/old.xml',
            'https://site.example.test/',
        ]);
        expect(completeItem).toHaveBeenCalledWith(
            expect.objectContaining({
                feedUrl: 'https://site.example.test/index.xml',
                siteUrl: 'https://site.example.test/',
            }),
        );
    });

    it('does not mark an unparseable OPML URL as added', async () => {
        const completeItem = vi.fn(() =>
            Effect.succeed({ state: 'succeeded' as const }),
        );
        const recordFailure = vi.fn(() =>
            Effect.succeed({ terminal: true, availableAt: null }),
        );
        const claimJob = () =>
            claimed({
                operationId: 'invalid-feed',
                title: null,
                customTitle: null,
                feedUrl: 'https://site.example.test/page',
                siteUrl: 'https://fallback.example.test/',
                categoryPath: [],
            });
        const discoverFeed = vi.fn(() =>
            Effect.fail(new FeedParseError({ reason: 'unsupported_feed' })),
        );

        await expect(
            withOpml(
                { claimJob, completeItem, recordFailure },
                { discoverFeed },
                (opml) =>
                    opml.processQueueMessage(
                        { operationId: 'invalid-feed' },
                        'consumer',
                    ),
            ),
        ).resolves.toEqual({ action: 'dead', reason: 'terminal_failure' });
        expect(completeItem).not.toHaveBeenCalled();
        expect(discoverFeed).toHaveBeenCalledTimes(1);
        expect(recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                retryable: false,
                errorClass: 'FeedParseError',
                errorMessage: 'unsupported_feed',
            }),
        );
    });

    it('exports canonical and escaped custom titles compatibly', async () => {
        const exportSubscriptions = () =>
            Effect.succeed([
                {
                    category: 'A & B',
                    canonicalTitle: 'Feed "One"',
                    customTitle: 'My <Feed>',
                    feedUrl: 'https://one.example.test/rss?a=1&b=2',
                    siteUrl: null,
                },
                {
                    category: 'A & B',
                    canonicalTitle: 'Feed Two',
                    customTitle: null,
                    feedUrl: 'https://two.example.test/rss',
                    siteUrl: null,
                },
            ]);

        const document = await withOpml({ exportSubscriptions }, {}, (opml) =>
            opml.exportOpml(1),
        );
        expect(document).toContain('A &amp; B');
        expect(document).toContain(
            'text="My &lt;Feed&gt;" title="My &lt;Feed&gt;" customTitle="My &lt;Feed&gt;"',
        );
        expect(document).toContain('a=1&amp;b=2');
        expect(document).toContain('text="Feed Two" title="Feed Two" xmlUrl=');
        expect(document).not.toContain('customTitle="Feed Two"');
        expect(parseOpml(document)).toEqual([
            expect.objectContaining({
                title: 'My <Feed>',
                customTitle: 'My <Feed>',
                feedUrl: 'https://one.example.test/rss?a=1&b=2',
            }),
            expect.objectContaining({
                title: 'Feed Two',
                customTitle: null,
                feedUrl: 'https://two.example.test/rss',
            }),
        ]);
    });
});
