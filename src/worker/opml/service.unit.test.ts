import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import {
    FeedHttpError,
    FeedNetworkError,
    FeedParseError,
} from '../feeds/errors';
import { OpmlItemRetryable } from './errors';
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
        failImport: unused,
        startImport: unused,
        startItem: unused,
        completeItem: unused,
        recordFailure: unused,
        giveUpItem: unused,
        failUnstartedImports: unused,
        stalledImports: unused,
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
                    startWorkflow: async () => undefined,
                    workflowStatus: async () => 'running',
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

const started = (item: {
    readonly title: string | null;
    readonly customTitle: string | null;
    readonly feedUrl: string;
    readonly siteUrl: string | null;
    readonly categoryPath: readonly string[];
}) =>
    Effect.succeed({
        itemId: 1,
        importId: 2,
        userId: 3,
        normalizedFeedUrl: item.feedUrl,
        attemptCount: 1,
        maxAttempts: 5,
        ...item,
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
    it('starts one workflow per stored import', async () => {
        const createImport = vi.fn(() =>
            Effect.succeed({
                id: 42,
                state: 'pending' as const,
                filename: null,
                totalItems: 1,
                succeededItems: 0,
                failedItems: 0,
                skippedItems: 0,
                startedAt: null,
                completedAt: null,
                createdAt: 1_000,
                updatedAt: 1_000,
                errors: [],
            }),
        );
        const startWorkflow = vi.fn(async (_importId: number) => undefined);

        await withOpml(
            { createImport },
            { startWorkflow, generateId: () => Effect.succeed(42) },
            (opml) =>
                opml.createImport(
                    3,
                    '<opml version="2.0"><body><outline xmlUrl="https://one.example.test/rss" /></body></opml>',
                ),
        );
        expect(createImport).toHaveBeenCalledTimes(1);
        expect(startWorkflow.mock.calls).toEqual([[42]]);
    });

    it('fails the import when its workflow cannot start', async () => {
        const createImport = vi.fn(() =>
            Effect.succeed({
                id: 42,
                state: 'pending' as const,
                filename: null,
                totalItems: 1,
                succeededItems: 0,
                failedItems: 0,
                skippedItems: 0,
                startedAt: null,
                completedAt: null,
                createdAt: 1_000,
                updatedAt: 1_000,
                errors: [],
            }),
        );
        const failImport = vi.fn(() => Effect.succeed(undefined));

        await expect(
            withOpml(
                { createImport, failImport },
                {
                    startWorkflow: () => Promise.reject(new Error('down')),
                    generateId: () => Effect.succeed(42),
                },
                (opml) =>
                    opml.createImport(
                        3,
                        '<opml version="2.0"><body><outline xmlUrl="https://one.example.test/rss" /></body></opml>',
                    ),
            ),
        ).rejects.toMatchObject({ _tag: 'StorageError' });
        expect(failImport).toHaveBeenCalledWith(
            42,
            'workflow_start_failed',
            expect.stringContaining('down'),
        );
    });

    it('retries a transient failure, then fails the item on its last attempt', async () => {
        const recordFailure = vi.fn(() => Effect.succeed(true));
        const discoverFeed = () => Effect.fail(new FeedNetworkError());
        const item = {
            title: null,
            customTitle: null,
            feedUrl: 'https://flaky.example.test/rss',
            siteUrl: null,
            categoryPath: [],
        };

        await expect(
            withOpml(
                { startItem: () => started(item), recordFailure },
                { discoverFeed },
                (opml) => opml.importItem(1, { lastAttempt: false }),
            ),
        ).rejects.toBeInstanceOf(OpmlItemRetryable);
        expect(recordFailure).toHaveBeenLastCalledWith(
            expect.objectContaining({ terminal: false }),
        );

        await expect(
            withOpml(
                { startItem: () => started(item), recordFailure },
                { discoverFeed },
                (opml) => opml.importItem(1, { lastAttempt: true }),
            ),
        ).resolves.toBe('failed');
        expect(recordFailure).toHaveBeenLastCalledWith(
            expect.objectContaining({
                terminal: true,
                errorClass: 'FeedNetworkError',
            }),
        );
    });

    it('fails stalled imports only when their workflow stopped', async () => {
        const failImport = vi.fn(() => Effect.succeed(undefined));
        const statuses: Record<number, InstanceStatus['status']> = {
            1: 'errored',
            2: 'running',
            3: 'unknown',
            4: 'terminated',
        };

        await expect(
            withOpml(
                {
                    failUnstartedImports: () => Effect.succeed(2),
                    stalledImports: () => Effect.succeed([1, 2, 3, 4]),
                    failImport,
                },
                {
                    workflowStatus: async (importId) =>
                        statuses[importId] ?? 'unknown',
                },
                (opml) => opml.runCron(),
            ),
        ).resolves.toEqual({ failedImports: 4 });
        expect(failImport.mock.calls.map((call) => call.slice(0, 2))).toEqual([
            [1, 'workflow_errored'],
            [4, 'workflow_terminated'],
        ]);
    });

    it('does nothing for an item another attempt already finished', async () => {
        await expect(
            withOpml({ startItem: () => Effect.succeed(null) }, {}, (opml) =>
                opml.importItem(1, { lastAttempt: false }),
            ),
        ).resolves.toBe('already_done');
    });

    it('terminally fails a private normalized feed URL', async () => {
        const recordFailure = vi.fn(() => Effect.succeed(true));
        const startItem = () =>
            started({
                title: null,
                customTitle: null,
                feedUrl: 'http://127.0.0.1/rss',
                siteUrl: null,
                categoryPath: [],
            });

        await expect(
            withOpml({ startItem, recordFailure }, {}, (opml) =>
                opml.importItem(1, { lastAttempt: false }),
            ),
        ).resolves.toBe('failed');
        expect(recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                terminal: true,
                errorClass: 'FeedPolicyError',
                errorMessage: 'forbidden_ip_address',
            }),
        );
    });

    it('persists initial discovery without creating refresh work', async () => {
        const completeItem = vi.fn(() =>
            Effect.succeed({ state: 'succeeded' as const }),
        );
        const startItem = () =>
            started({
                title: 'Fallback title',
                customTitle: 'Custom title',
                feedUrl: 'https://site.example.test/',
                siteUrl: null,
                categoryPath: ['Tech'],
            });
        const generatedIds = [10, 11];

        await expect(
            withOpml(
                { startItem, completeItem },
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
                (opml) => opml.importItem(1, { lastAttempt: false }),
            ),
        ).resolves.toBe('succeeded');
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
        const startItem = () =>
            started({
                title: null,
                customTitle: null,
                feedUrl: 'https://feed.example.test/old.xml',
                siteUrl: 'https://site.example.test/',
                categoryPath: [],
            });
        const ids = [20, 21];

        await expect(
            withOpml(
                { startItem, completeItem },
                {
                    generateId: () => Effect.succeed(ids.shift() ?? Number.NaN),
                    discoverFeed,
                },
                (opml) => opml.importItem(1, { lastAttempt: false }),
            ),
        ).resolves.toBe('succeeded');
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
        const recordFailure = vi.fn(() => Effect.succeed(true));
        const startItem = () =>
            started({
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
                { startItem, completeItem, recordFailure },
                { discoverFeed },
                (opml) => opml.importItem(1, { lastAttempt: false }),
            ),
        ).resolves.toBe('failed');
        expect(completeItem).not.toHaveBeenCalled();
        expect(discoverFeed).toHaveBeenCalledTimes(1);
        expect(recordFailure).toHaveBeenCalledWith(
            expect.objectContaining({
                terminal: true,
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
