export const OPML_IMPORT_JOB_KIND = 'opml_import_feed';
export const OPML_IMPORT_TOPIC = 'opml_import_feed';
export const MAX_OPML_CHARACTERS = 2_000_000;
export const MAX_OPML_FEEDS = 500;
export const MAX_OPML_DEPTH = 50;
export const MAX_CATEGORY_SEGMENT_LENGTH = 120;
export const MAX_CUSTOM_TITLE_LENGTH = 255;
export const MAX_FLATTENED_CATEGORY_LENGTH = 255;
export const MAX_IMPORT_ERRORS = 20;
export const MAX_RECENT_IMPORTS = 20;
export const MAX_OUTBOX_BATCH = MAX_OPML_FEEDS;
export const MAX_QUEUE_SEND_BATCH = 50;
export const MAX_RECOVERY_BATCH = 50;
export const MAX_OUTBOX_ATTEMPTS = 10;
export const DEFAULT_ITEM_MAX_ATTEMPTS = 5;
export const DEFAULT_JOB_LEASE_MS = 5 * 60_000;
export const DEFAULT_OUTBOX_LEASE_MS = 60_000;
export const MAX_BACKOFF_MS = 6 * 60 * 60_000;

export interface ParsedOpmlItem {
    readonly position: number;
    readonly title: string | null;
    readonly customTitle: string | null;
    readonly feedUrl: string;
    readonly normalizedFeedUrl: string;
    readonly siteUrl: string | null;
    readonly categoryPath: readonly string[];
}

/** The whole Queue message: D1 holds everything else about the item. */
export interface OpmlQueueMessage {
    readonly operationId: string;
}
