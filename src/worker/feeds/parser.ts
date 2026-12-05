import { FeedParseError } from './errors';
import { decodeFeedBytes } from './parser-encoding';
import { entriesFromCandidates } from './parser-entries';
import { parseJsonFeed } from './parser-json';
import type { ParsedFeed, ParseFeedOptions } from './parser-types';
import { parseXmlFeed } from './parser-xml';

export { MAX_FEED_ENTRIES } from './parser-entries';
export type {
    ContentStatus,
    EntryUpdateMask,
    NormalizedFeedEntry,
    NormalizedFeedMetadata,
    ParsedFeed,
} from './parser-types';

const JSON_FEED_MIME_TYPES = new Set([
    'application/feed+json',
    'application/json',
]);

export const parseFeedDocument = async (
    bytes: Uint8Array,
    options: ParseFeedOptions,
): Promise<ParsedFeed> => {
    if (bytes.byteLength === 0) {
        throw new FeedParseError({ reason: 'empty_document' });
    }
    const decoded = decodeFeedBytes(bytes, options.contentType);
    const source = decoded.startsWith('\ufeff') ? decoded.slice(1) : decoded;
    const contentType = options.contentType
        ?.split(';', 1)[0]
        .trim()
        .toLowerCase();
    const firstCharacter = source.trimStart().at(0);
    const isJson =
        (contentType !== undefined && JSON_FEED_MIME_TYPES.has(contentType)) ||
        firstCharacter === '{' ||
        firstCharacter === '[';

    const { metadata, candidates } = isJson
        ? parseJsonFeed(source, options)
        : parseXmlFeed(source, contentType, options);
    const entries = await entriesFromCandidates(
        candidates,
        options.webCrypto ?? globalThis.crypto,
    );
    return { metadata, entries };
};
