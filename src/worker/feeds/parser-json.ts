import { FeedParseError } from './errors';
import { entryDateSelection } from './parser-dates';
import { type EntryCandidate, normalizedContent } from './parser-entries';
import { record, type XmlRecord } from './parser-nodes';
import { boundedText, escaped, plainTextTitle } from './parser-text';
import type { NormalizedFeedMetadata, ParseFeedOptions } from './parser-types';
import { resolveHttpUrl } from './parser-url';

const JSON_FEED_VERSIONS = new Set([
    'https://jsonfeed.org/version/1',
    'https://jsonfeed.org/version/1.1',
]);

const jsonText = (value: unknown): string | undefined => {
    if (typeof value !== 'string') {
        return undefined;
    }
    const text = value.trim();
    return text === '' ? undefined : text;
};

const jsonContent = (value: unknown): string | undefined =>
    typeof value === 'string' && value.trim() !== '' ? value : undefined;

const jsonAuthor = (container: XmlRecord): string | undefined => {
    if (Array.isArray(container.authors)) {
        for (const value of container.authors) {
            const name = jsonText(record(value)?.name);
            if (name !== undefined) {
                return boundedText(name, 1_000);
            }
        }
    }
    return boundedText(jsonText(record(container.author)?.name), 1_000);
};

const candidateFromJsonItem = (
    value: unknown,
    sourceIndex: number,
    finalUrl: URL,
    fetchedAt: number,
    feedAuthor: string | undefined,
): EntryCandidate | undefined => {
    const item = record(value);
    if (item === undefined) {
        return undefined;
    }

    // JSON Feed requires readers to coerce numeric IDs to strings.
    const sourceId =
        typeof item.id === 'number' && Number.isFinite(item.id)
            ? String(item.id)
            : jsonText(item.id);
    if (sourceId === undefined || sourceId.length > 4_096) {
        return undefined;
    }

    const contentHtml = jsonContent(item.content_html);
    const contentText = jsonContent(item.content_text);
    if (contentHtml === undefined && contentText === undefined) {
        return undefined;
    }
    const content = () =>
        normalizedContent(
            contentHtml ??
                (contentText === undefined ? undefined : escaped(contentText)),
            finalUrl,
        );
    const rawTitle = plainTextTitle(jsonText(item.title), 2_000);
    const itemAuthor = jsonAuthor(item);
    const rawPublished = jsonText(item.date_published);
    const rawUpdated = jsonText(item.date_modified);
    const dates = entryDateSelection(rawPublished, rawUpdated, fetchedAt);
    if (dates === undefined) {
        return undefined;
    }
    const { published, sourceUpdatedAt } = dates;
    const url =
        resolveHttpUrl(jsonText(item.url), finalUrl) ??
        resolveHttpUrl(jsonText(item.external_url), finalUrl);

    return {
        sourceIdentity: `id:${sourceId}`,
        sourceId,
        title: rawTitle ?? 'Untitled',
        url,
        author: itemAuthor ?? feedAuthor ?? null,
        publishedAt: published ?? sourceUpdatedAt ?? fetchedAt,
        sourceUpdatedAt,
        sortTimestamp: published ?? sourceUpdatedAt,
        content,
        updateMask: {
            title: rawTitle !== undefined,
            url: url !== null,
            author: itemAuthor !== undefined,
            publishedAt: published !== null,
            sourceUpdatedAt: sourceUpdatedAt !== null,
            content: true,
        },
        sourceIndex,
    };
};

const jsonFeed = (
    document: unknown,
    finalUrl: URL,
    fetchedAt: number,
): {
    readonly metadata: NormalizedFeedMetadata;
    readonly candidates: readonly EntryCandidate[];
} => {
    const feed = record(document);
    const version = jsonText(feed?.version);
    const title = jsonText(feed?.title);
    if (
        feed === undefined ||
        version === undefined ||
        !JSON_FEED_VERSIONS.has(version) ||
        title === undefined ||
        !Array.isArray(feed.items)
    ) {
        throw new FeedParseError({ reason: 'unsupported_feed' });
    }

    const metadata: NormalizedFeedMetadata = {
        title: plainTextTitle(title, 500) ?? finalUrl.hostname,
        siteUrl: resolveHttpUrl(jsonText(feed.home_page_url), finalUrl),
        faviconUrl:
            resolveHttpUrl(jsonText(feed.favicon), finalUrl) ??
            resolveHttpUrl(jsonText(feed.icon), finalUrl),
        description: boundedText(jsonText(feed.description), 4_000) ?? null,
        sourceUpdatedAt: null,
    };
    const feedAuthor = jsonAuthor(feed);
    const candidates = feed.items
        .map((item, sourceIndex) =>
            candidateFromJsonItem(
                item,
                sourceIndex,
                finalUrl,
                fetchedAt,
                feedAuthor,
            ),
        )
        .filter(
            (candidate): candidate is EntryCandidate => candidate !== undefined,
        );

    return { metadata, candidates };
};

export const parseJsonFeed = (source: string, options: ParseFeedOptions) => {
    let document: unknown;
    try {
        document = JSON.parse(source);
    } catch {
        throw new FeedParseError({ reason: 'malformed_json' });
    }
    return jsonFeed(document, options.finalUrl, options.fetchedAt);
};
