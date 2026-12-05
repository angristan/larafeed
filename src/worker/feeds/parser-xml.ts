import { XMLParser } from 'fast-xml-parser';

import { FeedParseError } from './errors';
import {
    MAX_PUBLISHER_REFRESH_INTERVAL_MS,
    MAX_XML_ENTITY_EXPANSIONS,
} from './limits';
import { atomHtml, atomLink } from './parser-atom';
import {
    entryDateSelection,
    parseSourceDate,
    validTimestamp,
} from './parser-dates';
import { type EntryCandidate, normalizedContent } from './parser-entries';
import {
    array,
    firstRecord,
    firstText,
    htmlFromValue,
    record,
    scalarText,
    type XmlRecord,
} from './parser-nodes';
import { boundedText, plainTextTitle } from './parser-text';
import type { NormalizedFeedMetadata, ParseFeedOptions } from './parser-types';
import { resolveHttpUrl } from './parser-url';

type FeedKind = 'rss' | 'atom' | 'rdf';

interface FeedShape {
    readonly kind: FeedKind;
    readonly metadata: XmlRecord;
    readonly items: readonly unknown[];
}

const parser = new XMLParser({
    allowBooleanAttributes: false,
    ignoreAttributes: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    maxNestedTags: 100,
    parseAttributeValue: false,
    parseTagValue: false,
    processEntities: {
        enabled: true,
        maxEntityCount: 0,
        maxEntitySize: 0,
        maxExpandedLength: 100_000,
        maxTotalExpansions: MAX_XML_ENTITY_EXPANSIONS,
    },
    // The default object representation groups children by tag name, which
    // destroys mixed XHTML order (for example p, h2, p, ol becomes p, p, h2,
    // ol). Keep entry bodies raw until the HTML sanitizer processes them.
    stopNodes: [
        'rss.channel.item.encoded',
        'rss.channel.item.content',
        'rss.channel.item.description',
        'rss.channel.item.summary',
        'feed.entry.content',
        'feed.entry.summary',
        'rdf.item.encoded',
        'rdf.item.content',
        'rdf.item.description',
        'rdf.item.summary',
    ],
    removeNSPrefix: true,
    transformAttributeName: (name) =>
        name.split(':').at(-1)?.toLowerCase() ?? name,
    transformTagName: (name) => name.split(':').at(-1)?.toLowerCase() ?? name,
    trimValues: true,
});

const feedShape = (document: unknown): FeedShape => {
    const root = record(document);
    const rss = firstRecord(root?.rss);
    const rssChannel = firstRecord(rss?.channel);
    if (rssChannel !== undefined) {
        return {
            kind: 'rss',
            metadata: rssChannel,
            items: array(rssChannel.item),
        };
    }

    const atom = firstRecord(root?.feed);
    if (atom !== undefined) {
        return {
            kind: 'atom',
            metadata: atom,
            items: array(atom.entry),
        };
    }

    const rdf = firstRecord(root?.rdf);
    const rdfChannel = firstRecord(rdf?.channel);
    if (rdf !== undefined && rdfChannel !== undefined) {
        return {
            kind: 'rdf',
            metadata: rdfChannel,
            items: array(rdf.item),
        };
    }

    throw new FeedParseError({ reason: 'unsupported_feed' });
};

const feedIconUrl = (shape: FeedShape, finalUrl: URL): string | null => {
    if (shape.kind === 'atom') {
        return resolveHttpUrl(
            firstText(shape.metadata, 'icon', 'logo'),
            finalUrl,
        );
    }

    const image = firstRecord(shape.metadata.image);
    return resolveHttpUrl(
        firstText(image ?? {}, 'url') ?? scalarText(image?.['@_href']),
        finalUrl,
    );
};

const metadataFromShape = (
    shape: FeedShape,
    finalUrl: URL,
    fetchedAt: number,
): NormalizedFeedMetadata => {
    const title =
        plainTextTitle(firstText(shape.metadata, 'title'), 500) ??
        finalUrl.hostname;
    const siteUrl =
        shape.kind === 'atom'
            ? atomLink(shape.metadata.link, finalUrl, 'alternate')
            : resolveHttpUrl(firstText(shape.metadata, 'link'), finalUrl);
    const sourceUpdatedAt = validTimestamp(
        parseSourceDate(
            firstText(shape.metadata, 'updated', 'lastbuilddate', 'date'),
            fetchedAt,
        ),
    );

    const ttlText =
        shape.kind === 'rss' ? firstText(shape.metadata, 'ttl') : undefined;
    const ttlMinutes =
        ttlText !== undefined && /^\d+$/u.test(ttlText)
            ? Number(ttlText)
            : Number.NaN;
    const refreshIntervalMs =
        Number.isSafeInteger(ttlMinutes) && ttlMinutes > 0
            ? Math.min(MAX_PUBLISHER_REFRESH_INTERVAL_MS, ttlMinutes * 60_000)
            : null;

    return {
        title,
        siteUrl,
        faviconUrl: feedIconUrl(shape, finalUrl),
        description:
            boundedText(
                firstText(shape.metadata, 'subtitle', 'description'),
                4_000,
            ) ?? null,
        sourceUpdatedAt,
        ...(refreshIntervalMs === null ? {} : { refreshIntervalMs }),
    };
};

const itemLink = (
    kind: FeedKind,
    item: XmlRecord,
    finalUrl: URL,
): string | null =>
    kind === 'atom'
        ? atomLink(item.link, finalUrl, 'alternate')
        : resolveHttpUrl(firstText(item, 'link'), finalUrl);

const contentForItem = (
    kind: FeedKind,
    item: XmlRecord,
): string | undefined => {
    for (const key of ['encoded', 'content', 'description', 'summary']) {
        const content =
            kind === 'atom' ? atomHtml(item[key]) : htmlFromValue(item[key]);
        if (content !== undefined && content.trim() !== '') {
            return content;
        }
    }
    return undefined;
};

// An HTML document starts with an HTML doctype or root element, possibly
// after an XML declaration and comments.
const HTML_DOCUMENT_START =
    /^(?:<\?xml[^>]*\?>\s*)?(?:<!--[\s\S]*?-->\s*)*<(?:!doctype\s+html|html)[\s>]/iu;

const candidateFromItem = (
    kind: FeedKind,
    value: unknown,
    sourceIndex: number,
    finalUrl: URL,
    fetchedAt: number,
): EntryCandidate | undefined => {
    const item = record(value);
    if (item === undefined) {
        return undefined;
    }

    const rawSourceId =
        firstText(item, 'guid', 'id') ?? scalarText(item['@_about']) ?? null;
    const sourceId = boundedText(rawSourceId ?? undefined, 4_096) ?? null;
    const url = itemLink(kind, item, finalUrl);
    const rawTitle = plainTextTitle(firstText(item, 'title'), 2_000);
    const title = rawTitle ?? 'Untitled';
    const rawContent = contentForItem(kind, item);
    const contentProvided = [
        'encoded',
        'content',
        'description',
        'summary',
    ].some((key) => Object.hasOwn(item, key));
    const content = () => normalizedContent(rawContent, finalUrl);
    const rawPublished = firstText(item, 'pubdate', 'published', 'date');
    const rawUpdated = firstText(item, 'updated', 'modified');
    const dates = entryDateSelection(rawPublished, rawUpdated, fetchedAt);
    if (dates === undefined) {
        return undefined;
    }
    const { published, sourceUpdatedAt } = dates;

    if (
        sourceId === null &&
        url === null &&
        title === 'Untitled' &&
        rawPublished === undefined &&
        rawUpdated === undefined &&
        // Only items with nothing else to identify them need their body
        // sanitized here; the rest wait until they make the cut.
        content().contentStatus === 'empty'
    ) {
        return undefined;
    }

    // The fallback includes only stable source fields. It deliberately excludes
    // fetch time and source order so retries and feed reordering deduplicate.
    const fallback = [
        title,
        rawPublished ?? '',
        rawUpdated ?? '',
        rawContent?.slice(0, 4_096) ?? '',
    ].join('\n');
    const sourceIdentity =
        rawSourceId !== null
            ? `id:${rawSourceId}`
            : url !== null
              ? `url:${url}`
              : `fallback:${fallback}`;

    const author = boundedText(
        firstText(item, 'author', 'creator') ??
            scalarText(firstRecord(item.author)?.name),
        1_000,
    );
    return {
        sourceIdentity,
        sourceId,
        title,
        url,
        author: author ?? null,
        publishedAt: published ?? sourceUpdatedAt ?? fetchedAt,
        sourceUpdatedAt,
        sortTimestamp: published ?? sourceUpdatedAt,
        content: () => {
            try {
                return content();
            } catch {
                // An item that fails to sanitize is skipped, as it was when
                // every item was sanitized up front.
                return undefined;
            }
        },
        updateMask: {
            title: rawTitle !== undefined,
            url: url !== null,
            author: author !== undefined,
            publishedAt: published !== null,
            sourceUpdatedAt: sourceUpdatedAt !== null,
            content: contentProvided,
        },
        sourceIndex,
    };
};

const HTML_MIME_TYPES = new Set(['text/html', 'application/xhtml+xml']);

export const parseXmlFeed = (
    source: string,
    contentType: string | undefined,
    options: ParseFeedOptions,
) => {
    if (HTML_DOCUMENT_START.test(source.trimStart())) {
        throw new FeedParseError({ reason: 'html_page' });
    }
    // A web page served as HTML also fails the checks below; say so.
    const servedAsHtml =
        contentType !== undefined && HTML_MIME_TYPES.has(contentType);
    const declarationScan = source.replace(/<!\[CDATA\[[\s\S]*?\]\]>/gu, '');
    if (/<!\s*(?:doctype|entity)\b/iu.test(declarationScan)) {
        throw new FeedParseError({
            reason: servedAsHtml ? 'html_page' : 'forbidden_declaration',
        });
    }

    let document: unknown;
    try {
        document = parser.parse(source, true);
    } catch {
        throw new FeedParseError({
            reason: servedAsHtml ? 'html_page' : 'malformed_xml',
        });
    }

    const shape = feedShape(document);
    const candidates = shape.items
        .map((item, sourceIndex) => {
            try {
                return candidateFromItem(
                    shape.kind,
                    item,
                    sourceIndex,
                    options.finalUrl,
                    options.fetchedAt,
                );
            } catch {
                return undefined;
            }
        })
        .filter(
            (candidate): candidate is EntryCandidate => candidate !== undefined,
        );
    return {
        metadata: metadataFromShape(shape, options.finalUrl, options.fetchedAt),
        candidates,
    };
};
