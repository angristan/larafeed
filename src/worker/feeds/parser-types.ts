export type ContentStatus = 'stored' | 'empty' | 'oversized';

export interface EntryUpdateMask {
    readonly title: boolean;
    readonly url: boolean;
    readonly author: boolean;
    readonly publishedAt: boolean;
    readonly sourceUpdatedAt: boolean;
    readonly content: boolean;
}

export interface NormalizedFeedMetadata {
    readonly title: string;
    readonly siteUrl: string | null;
    readonly faviconUrl: string | null;
    readonly description: string | null;
    readonly sourceUpdatedAt: number | null;
    readonly refreshIntervalMs?: number | null;
}

export interface NormalizedFeedEntry {
    /** Canonical parser identity. Priority: source ID, resolved link, fallback. */
    readonly sourceIdentity: string;
    readonly deduplicationKey: Uint8Array;
    readonly sourceId: string | null;
    readonly title: string;
    readonly url: string | null;
    readonly author: string | null;
    readonly publishedAt: number;
    readonly sourceUpdatedAt: number | null;
    readonly contentHtml: string | null;
    readonly contentEncodedSize: number;
    readonly contentStatus: ContentStatus;
    readonly updateMask: EntryUpdateMask;
}

export interface ParsedFeed {
    readonly metadata: NormalizedFeedMetadata;
    readonly entries: readonly NormalizedFeedEntry[];
}

export interface ParseFeedOptions {
    readonly finalUrl: URL;
    readonly fetchedAt: number;
    readonly contentType?: string | null;
    readonly webCrypto?: Crypto;
}
