import type { EntryUpdateMask, NormalizedFeedEntry } from './parser-types';
import { MAX_CONTENT_BYTES, sanitizeArticleHtml } from './sanitize';

// Keep initial imports and refreshes bounded while retaining the newest posts.
// D1 sequence IDs are assigned oldest-to-newest within this selected window.
export const MAX_FEED_ENTRIES = 20;

export interface EntryCandidate {
    readonly sourceIdentity: string;
    readonly sourceId: string | null;
    readonly title: string;
    readonly url: string | null;
    readonly author: string | null;
    readonly publishedAt: number;
    readonly sourceUpdatedAt: number | null;
    readonly sortTimestamp: number | null;
    /**
     * Sanitizes the item body on demand. A feed can carry hundreds of
     * items, but only the newest MAX_FEED_ENTRIES are kept, so the parser
     * selects first and sanitizes only the kept entries. Undefined drops
     * the candidate.
     */
    readonly content: () => EntryContent | undefined;
    readonly updateMask: EntryUpdateMask;
    readonly sourceIndex: number;
}

type EntryContent = Pick<
    NormalizedFeedEntry,
    'contentHtml' | 'contentEncodedSize' | 'contentStatus'
>;

export const normalizedContent = (
    source: string | undefined,
    finalUrl: URL,
): EntryContent => {
    if (source === undefined) {
        return {
            contentHtml: null,
            contentEncodedSize: 0,
            contentStatus: 'empty',
        };
    }

    const html = sanitizeArticleHtml(source, finalUrl);
    if (html === '') {
        return {
            contentHtml: null,
            contentEncodedSize: 0,
            contentStatus: 'empty',
        };
    }

    const encodedSize = new TextEncoder().encode(html).byteLength;
    return encodedSize > MAX_CONTENT_BYTES
        ? {
              contentHtml: null,
              contentEncodedSize: encodedSize,
              contentStatus: 'oversized',
          }
        : {
              contentHtml: html,
              contentEncodedSize: encodedSize,
              contentStatus: 'stored',
          };
};

const digestIdentity = async (
    identity: string,
    webCrypto: Crypto,
): Promise<Uint8Array> =>
    new Uint8Array(
        await webCrypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(identity),
        ),
    );

export const entriesFromCandidates = async (
    candidates: readonly EntryCandidate[],
    webCrypto: Crypto,
): Promise<readonly NormalizedFeedEntry[]> => {
    const sorted = [...candidates].sort((left, right) => {
        if (left.sortTimestamp === null && right.sortTimestamp === null) {
            return left.sourceIndex - right.sourceIndex;
        }
        if (left.sortTimestamp === null) {
            return 1;
        }
        if (right.sortTimestamp === null) {
            return -1;
        }
        return (
            right.sortTimestamp - left.sortTimestamp ||
            left.sourceIndex - right.sourceIndex
        );
    });
    const entries: NormalizedFeedEntry[] = [];
    const seen = new Set<string>();
    for (const candidate of sorted) {
        if (entries.length === MAX_FEED_ENTRIES) break;
        const deduplicationKey = await digestIdentity(
            candidate.sourceIdentity,
            webCrypto,
        );
        const key = Array.from(deduplicationKey, (byte) =>
            byte.toString(16).padStart(2, '0'),
        ).join('');
        if (seen.has(key)) {
            continue;
        }
        const content = candidate.content();
        if (content === undefined) {
            continue;
        }
        seen.add(key);

        const {
            sortTimestamp: _,
            sourceIndex: __,
            content: ___,
            ...entry
        } = candidate;
        entries.push({
            ...entry,
            ...content,
            deduplicationKey,
        });
    }
    // D1 assigns sequence IDs in iteration order. Reverse only after selecting
    // and deduplicating newest-first so duplicate precedence stays unchanged,
    // while newer entries receive higher IDs within each refresh batch.
    return entries.reverse();
};
