import type { ReaderEntryDetail } from '@shared/schemas/reader';
import { Effect } from 'effect';

import { errorTag } from '../errors';
import { htmlToText, truncateText } from './content';
import type { McpToolServices } from './services';

/*
 * Loads one entry for MCP and renders it for a language model: metadata, the
 * article body as plain text or HTML, an optional full-article fetch, and a
 * size limit so one long article cannot fill the client's context.
 */

export type EntryFormat = 'text' | 'html';

type EntryContentServices = Pick<McpToolServices, 'reader' | 'fullContent'>;

export interface EntryContentOptions {
    readonly format: EntryFormat;
    readonly maxChars: number;
    readonly fullContent: boolean;
}

/** The entry as returned in `structuredContent`. */
export interface RenderedEntry {
    readonly id: number;
    readonly title: string;
    readonly url: string | null;
    readonly author: string | null;
    readonly feedId: number;
    readonly feed: string;
    readonly publishedAt: string;
    readonly read: boolean;
    readonly starred: boolean;
    readonly archived: boolean;
    /** `article` when the body came from the fetched web page. */
    readonly contentSource: 'feed' | 'article';
    /** Why the full article was not used, when it was requested. */
    readonly fullContentError: string | null;
    readonly truncated: boolean;
    readonly content: string;
}

const fullContentErrors: Readonly<Record<string, string>> = {
    FullContentDisabled: 'full article fetching is turned off',
    RateLimited: 'too many article fetches; try again in a minute',
    FullContentSourceMissing: 'the entry has no article URL',
    FullContentExtractError: 'no article text was found on the page',
    FullContentTooLarge: 'the article is too large',
    FullContentUnavailable: 'the website did not respond correctly',
    FullContentFetchError: 'the website could not be fetched',
};

/**
 * Returns the fetched article HTML, or the reason it is unavailable. Fetching
 * failures never fail the tool: the feed's own content is still useful.
 */
const fetchArticleHtml = (
    services: EntryContentServices,
    userId: number,
    entryId: number,
): Effect.Effect<
    { readonly html: string } | { readonly error: string },
    never
> => {
    const fullContent = services.fullContent;
    if (fullContent === null) {
        return Effect.succeed({ error: fullContentErrors.FullContentDisabled });
    }
    return fullContent.limit(userId).pipe(
        Effect.flatMap(() => fullContent.fetchContent(userId, entryId)),
        Effect.map((response) =>
            response.fullContent === null
                ? { error: fullContentErrors.FullContentExtractError }
                : { html: response.fullContent.html },
        ),
        Effect.catch((error: unknown) =>
            Effect.succeed({
                error:
                    fullContentErrors[errorTag(error) ?? ''] ??
                    'the article could not be fetched',
            }),
        ),
    );
};

const iso = (timestamp: number): string => new Date(timestamp).toISOString();

export const loadEntry = (
    services: EntryContentServices,
    userId: number,
    entryId: number,
    options: EntryContentOptions,
) =>
    Effect.gen(function* () {
        const entry: ReaderEntryDetail = yield* services.reader.findEntry(
            userId,
            entryId,
        );
        let html = entry.contentHtml ?? '';
        let contentSource: RenderedEntry['contentSource'] = 'feed';
        let fullContentError: string | null = null;
        if (options.fullContent) {
            const article = yield* fetchArticleHtml(services, userId, entryId);
            if ('html' in article) {
                html = article.html;
                contentSource = 'article';
            } else {
                fullContentError = article.error;
            }
        }
        const body =
            options.format === 'html'
                ? html
                : yield* Effect.promise(() => htmlToText(html));
        const { text, truncated } = truncateText(body, options.maxChars);
        return {
            id: entry.id,
            title: entry.title,
            url: entry.url,
            author: entry.author,
            feedId: entry.feedId,
            feed: entry.customFeedName ?? entry.feedName,
            publishedAt: iso(entry.publishedAt),
            read: entry.read,
            starred: entry.starred,
            archived: entry.archived,
            contentSource,
            fullContentError,
            truncated,
            content: text,
        } satisfies RenderedEntry;
    });

/**
 * Renders an entry as compact text:
 *
 *   # Title
 *   8710 · Phoronix (feed 12) · by Ana · 2026-10-12 14:03 · read, starred
 *   https://example.com/article
 *
 *   Body…
 */
export const renderEntry = (entry: RenderedEntry): string => {
    const status = [
        entry.read ? 'read' : 'unread',
        ...(entry.starred ? ['starred'] : []),
        ...(entry.archived ? ['archived'] : []),
    ].join(', ');
    const meta = [
        String(entry.id),
        `${entry.feed} (feed ${entry.feedId})`,
        ...(entry.author === null ? [] : [`by ${entry.author}`]),
        entry.publishedAt.slice(0, 16).replace('T', ' '),
        status,
    ].join(' · ');
    const notes = [
        ...(entry.contentSource === 'article'
            ? ['(Full article fetched from the website.)']
            : []),
        ...(entry.fullContentError === null
            ? []
            : [`(Feed content only: ${entry.fullContentError}.)`]),
    ];
    const body =
        entry.content.length > 0
            ? entry.content
            : '(No stored content. Try fullContent: true.)';
    return [
        `# ${entry.title || '(untitled)'}`,
        meta,
        ...(entry.url === null ? [] : [entry.url]),
        ...notes,
        '',
        entry.truncated
            ? `${body}\n(Truncated; raise maxChars for more.)`
            : body,
    ].join('\n');
};

/**
 * Builds plain-text excerpts from HTML prefixes. A prefix may cut a tag in
 * half; HTMLRewriter treats the rest as text, which the truncation drops.
 */
export const buildExcerpts = (
    prefixes: ReadonlyMap<number, string>,
    maxChars: number,
): Effect.Effect<ReadonlyMap<number, string>> =>
    Effect.forEach(
        [...prefixes],
        ([entryId, html]) =>
            Effect.promise(() => htmlToText(html)).pipe(
                Effect.map(
                    (text) =>
                        [entryId, truncateText(text, maxChars).text] as const,
                ),
            ),
        { concurrency: 8 },
    ).pipe(Effect.map((pairs) => new Map(pairs)));

export const excerptsFor = (
    services: Pick<McpToolServices, 'contentPrefixes'>,
    userId: number,
    entryIds: readonly number[],
    chars: number,
) =>
    chars === 0 || entryIds.length === 0
        ? Effect.succeed(new Map<number, string>())
        : services
              .contentPrefixes(
                  userId,
                  entryIds,
                  // Markup usually outweighs text, so read several
                  // times the excerpt length.
                  Math.min(16_384, chars * 8 + 2_048),
              )
              .pipe(
                  Effect.flatMap((prefixes) => buildExcerpts(prefixes, chars)),
              );
