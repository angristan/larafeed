export const MAX_OPML_CHARACTERS = 2_000_000;
export const MAX_OPML_FEEDS = 500;
export const MAX_OPML_DEPTH = 50;
export const MAX_CATEGORY_SEGMENT_LENGTH = 120;
export const MAX_CUSTOM_TITLE_LENGTH = 255;
export const MAX_FLATTENED_CATEGORY_LENGTH = 255;
export const MAX_IMPORT_ERRORS = 20;
export const MAX_RECENT_IMPORTS = 20;
/** Attempts per feed: the workflow step's retries plus one. */
export const OPML_ITEM_ATTEMPTS = 5;

export interface ParsedOpmlItem {
    readonly position: number;
    readonly title: string | null;
    readonly customTitle: string | null;
    readonly feedUrl: string;
    readonly normalizedFeedUrl: string;
    readonly siteUrl: string | null;
    readonly categoryPath: readonly string[];
}

/** The parameters of one OPML import workflow instance. */
export interface OpmlImportParams {
    readonly importId: number;
}
