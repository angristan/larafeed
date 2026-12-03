import { Effect } from 'effect';
import { TestClock } from 'effect/testing';
import type { Nodes } from 'hast';
import { fromHtml } from 'hast-util-from-html';
import { describe, expect, it, vi } from 'vitest';
import { RateLimited } from '../errors';
import type { SummaryConfig } from './config';
import {
    SummaryContentChanged,
    SummaryFeatureDisabled,
    SummaryGenerationInProgress,
    SummaryProviderError,
} from './errors';
import type { SummaryProvider } from './provider';
import { SummaryRepository } from './repository';
import { Summaries, type SummaryOptions } from './service';
import {
    providerHtml,
    SUMMARY_EMPTY_CONTENT_HTML,
    SUMMARY_MAX_ARTICLE_BYTES,
    SUMMARY_MAX_HTML_BYTES,
} from './text';

type Repository = SummaryRepository['Service'];
type OwnedSummaryEntry = Effect.Success<
    ReturnType<Repository['findOwnedEntry']>
>;

const config: SummaryConfig = {
    enabled: true,
    gatewayName: 'larafeed-ai',
    model: '@cf/mistralai/mistral-small-3.1-24b-instruct',
    promptVersion: 'entry-summary-v1',
};
const entry: OwnedSummaryEntry = {
    entryId: 31,
    title: 'Article',
    url: 'https://example.test/article',
    contentHtml: '<p>Article content</p>',
    contentHash: new Uint8Array(32).fill(7),
    summary: null,
};
const cached = {
    id: 41,
    entryId: 31,
    html: '<p>Cached.</p>',
    model: config.model,
    promptVersion: config.promptVersion,
    generatedAt: 1_900_000_000_000,
};

const makeRepository = (owned: OwnedSummaryEntry) => ({
    findOwnedEntry: vi.fn<Repository['findOwnedEntry']>(() =>
        Effect.succeed(owned),
    ),
    claimGeneration: vi.fn<Repository['claimGeneration']>(() =>
        Effect.succeed(true),
    ),
    releaseGeneration: vi.fn<Repository['releaseGeneration']>(
        () => Effect.void,
    ),
    saveSummary: vi.fn<Repository['saveSummary']>((input) =>
        Effect.succeed({
            ...cached,
            id: input.id,
            html: input.html,
            generatedAt: input.now,
        }),
    ),
});
const makeProvider = (html: string): SummaryProvider => ({
    generate: vi.fn(() => Effect.succeed(html)),
});

/** The service on a stub repository, with Effect's clock at `now()`. */
const makeSummaryService = ({
    repository,
    now = () => 0,
    ...options
}: Partial<SummaryOptions> & {
    readonly config: SummaryConfig;
    readonly repository: Repository;
    readonly now?: () => number;
}) => {
    const service = Effect.runSync(
        Summaries.make({
            limiter: { limit: () => Promise.resolve({ success: true }) },
            ...options,
        }).pipe(Effect.provideService(SummaryRepository, repository)),
    );
    return {
        get: service.get,
        limit: service.limit,
        generate: (userId: number, entryId: number) =>
            TestClock.setTime(now()).pipe(
                Effect.andThen(service.generate(userId, entryId)),
                Effect.provide(TestClock.layer()),
            ),
    };
};

describe('summary service', () => {
    it('honors the kill switch without constructing a provider', async () => {
        const repository = makeRepository(entry);
        const service = makeSummaryService({
            config: {
                enabled: false,
                promptVersion: 'entry-summary-v1',
            },
            repository,
        });

        const error = await Effect.runPromise(service.generate(7, 31)).catch(
            (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(SummaryFeatureDisabled);
        expect(repository.findOwnedEntry).not.toHaveBeenCalled();
    });

    it('reads the latest cached summary while generation is disabled', async () => {
        const repository = makeRepository({ ...entry, summary: cached });
        const service = makeSummaryService({
            config: {
                enabled: false,
                promptVersion: 'entry-summary-v1',
            },
            repository,
        });

        await expect(Effect.runPromise(service.get(7, 31))).resolves.toEqual({
            summary: cached,
        });
        expect(repository.findOwnedEntry).toHaveBeenCalledWith(
            7,
            31,
            undefined,
        );
    });

    it('uses content hash, model, and prompt version cache before provider calls', async () => {
        const repository = makeRepository({ ...entry, summary: cached });
        const provider = makeProvider('<p>Unused</p>');
        const service = makeSummaryService({ config, repository, provider });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).resolves.toEqual({ summary: cached });
        expect(repository.findOwnedEntry).toHaveBeenCalledWith(7, 31, {
            model: config.model,
            promptVersion: config.promptVersion,
        });
        expect(provider.generate).not.toHaveBeenCalled();
        expect(repository.saveSummary).not.toHaveBeenCalled();
    });

    it('does not call the provider when another request owns generation', async () => {
        const repository = makeRepository(entry);
        vi.mocked(repository.claimGeneration).mockReturnValue(
            Effect.succeed(false),
        );
        const provider = makeProvider('<p>Unused</p>');
        const service = makeSummaryService({ config, repository, provider });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).rejects.toBeInstanceOf(SummaryGenerationInProgress);
        expect(provider.generate).not.toHaveBeenCalled();
        expect(repository.saveSummary).not.toHaveBeenCalled();
        expect(repository.releaseGeneration).not.toHaveBeenCalled();
    });

    it('reports content changes that happen before lease claim', async () => {
        const repository = makeRepository(entry);
        vi.mocked(repository.claimGeneration).mockReturnValue(
            Effect.succeed(false),
        );
        vi.mocked(repository.findOwnedEntry)
            .mockReturnValueOnce(Effect.succeed(entry))
            .mockReturnValueOnce(
                Effect.succeed({
                    ...entry,
                    contentHash: new Uint8Array(32).fill(8),
                }),
            );
        const provider = makeProvider('<p>Unused</p>');
        const service = makeSummaryService({ config, repository, provider });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).rejects.toBeInstanceOf(SummaryContentChanged);
        expect(provider.generate).not.toHaveBeenCalled();
    });

    it('releases generation ownership after provider failure', async () => {
        const repository = makeRepository(entry);
        const provider: SummaryProvider = {
            generate: () =>
                Effect.fail(new SummaryProviderError({ kind: 'transport' })),
        };
        const service = makeSummaryService({ config, repository, provider });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).rejects.toBeInstanceOf(SummaryProviderError);
        expect(repository.releaseGeneration).toHaveBeenCalledTimes(1);
    });

    it('sanitizes and bounds article input and provider HTML output', async () => {
        const repository = makeRepository({
            ...entry,
            contentHtml: `<p>${'é'.repeat(30_000)}</p><script>private()</script>`,
        });
        const provider = makeProvider(
            '```html\n<p onclick="bad()"><script>bad()</script><strong>Safe</strong><a href="https://tracker.test"> text</a><img src="https://tracker.test/pixel"></p>\n```',
        );
        const service = makeSummaryService({
            config,
            repository,
            provider,
            now: () => 1_900_000_000_100,
            generateId: () => Effect.succeed(42),
        });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).resolves.toMatchObject({
            summary: {
                id: 42,
                html: '<p><strong>Safe</strong> text</p>',
            },
        });
        const input = vi.mocked(provider.generate).mock.calls[0]?.[0];
        expect(input).toBeDefined();
        expect(new TextEncoder().encode(input?.articleText).byteLength).toBe(
            SUMMARY_MAX_ARTICLE_BYTES,
        );
        expect(input?.articleText).not.toContain('private');
        expect(repository.saveSummary).toHaveBeenCalledWith(
            expect.objectContaining({
                contentHash: entry.contentHash,
                model: config.model,
                promptVersion: config.promptVersion,
                html: '<p><strong>Safe</strong> text</p>',
            }),
        );
    });

    it('persists the legacy explanation without a provider for empty content', async () => {
        const repository = makeRepository({
            ...entry,
            contentHtml: '<script>not article content</script>',
        });
        const provider = makeProvider('<p>Unused</p>');
        const service = makeSummaryService({
            config,
            repository,
            provider,
            now: () => 1_900_000_000_100,
            generateId: () => Effect.succeed(42),
        });

        await expect(
            Effect.runPromise(service.generate(7, 31)),
        ).resolves.toMatchObject({
            summary: {
                id: 42,
                html: SUMMARY_EMPTY_CONTENT_HTML,
            },
        });
        expect(provider.generate).not.toHaveBeenCalled();
        expect(repository.claimGeneration).toHaveBeenCalledTimes(1);
        expect(repository.saveSummary).toHaveBeenCalledWith(
            expect.objectContaining({
                contentHash: entry.contentHash,
                html: SUMMARY_EMPTY_CONTENT_HTML,
            }),
        );
        expect(repository.releaseGeneration).toHaveBeenCalledTimes(1);
    });

    it('rejects sanitized output above the persistence bound', async () => {
        const provider = makeProvider(
            `<p>${'x'.repeat(SUMMARY_MAX_HTML_BYTES)}</p>`,
        );
        const repository = makeRepository(entry);
        const service = makeSummaryService({ config, repository, provider });

        const error = await Effect.runPromise(service.generate(7, 31)).catch(
            (cause: unknown) => cause,
        );
        expect(error).toBeInstanceOf(SummaryProviderError);
        expect(error).toMatchObject({ kind: 'output_too_large' });
        expect(repository.saveSummary).not.toHaveBeenCalled();
    });

    it('rate limits generation per user', async () => {
        const limit = vi.fn(() => Promise.resolve({ success: false }));
        const service = makeSummaryService({
            config,
            repository: makeRepository(entry),
            limiter: { limit },
        });

        await expect(
            Effect.runPromise(service.limit(7)),
        ).rejects.toBeInstanceOf(RateLimited);
        expect(limit).toHaveBeenCalledWith({ key: 'summary:7' });
    });

    it('keeps markup hidden in attribute values as text', () => {
        const html = providerHtml(
            '<p title="a><met<i>a http-equiv=refresh content=0;url=https://evil.test>">Safe</p><h2>Heading</h2><ul><li class="x">Item</li></ul>',
        );
        const elements: { tagName: string; attributes: number }[] = [];
        const walk = (node: Nodes): void => {
            if (node.type === 'element') {
                elements.push({
                    tagName: node.tagName,
                    attributes: Object.keys(node.properties).length,
                });
            }
            if ('children' in node) node.children.forEach(walk);
        };
        walk(fromHtml(html, { fragment: true }));

        // The attribute value must not come back as a live <meta> element.
        expect(elements).toEqual([
            { tagName: 'p', attributes: 0 },
            { tagName: 'ul', attributes: 0 },
            { tagName: 'li', attributes: 0 },
        ]);
        expect(html).toBe('<p>Safe</p>Heading<ul><li>Item</li></ul>');
    });
});
