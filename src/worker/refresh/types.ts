import type { SubscriptionFilterRules } from '@shared/schemas/subscriptions';
import type { Effect } from 'effect';

export const MAX_CONTENT_BYTES = 1_800_000;
export const MAX_DUE_FEEDS = 100;
export const MAX_ERROR_CLASS_LENGTH = 64;
export const MAX_ERROR_MESSAGE_LENGTH = 512;
export const DEFAULT_REFRESH_INTERVAL_MS = 15 * 60_000;
export const UNCHANGED_REFRESH_INTERVALS_MS = [
    30 * 60_000,
    60 * 60_000,
    2 * 60 * 60_000,
    6 * 60 * 60_000,
    24 * 60 * 60_000,
] as const;
export const MANUAL_REFRESH_COOLDOWN_MS = 5 * 60_000;
// Wait after the 1st, 2nd, ... failed refresh in a row. A failing feed is
// never dropped: after the last step it is retried once a day.
export const FAILED_REFRESH_BACKOFF_MS = [
    60 * 60_000,
    3 * 60 * 60_000,
    6 * 60 * 60_000,
    12 * 60 * 60_000,
    24 * 60 * 60_000,
] as const;
export const MAX_FAILED_REFRESH_BACKOFF_MS = 24 * 60 * 60_000;
// About a week of 404 or 410 responses with the backoff above. The flag only
// labels the feed; it is still refreshed once a day.
export const GONE_AFTER_NOT_FOUND_REFRESHES = 10;
export const FEED_REFRESH_RETENTION_MS = 90 * 24 * 60 * 60_000;
export const MAX_HISTORY_CLEANUP = 500;

/**
 * A refresh of one feed at one point of its schedule. `slot` is the
 * feed's `next_refresh_at` when the refresh was planned; the refresh
 * stores its result only while the feed is still there.
 */
export interface RefreshTarget {
    readonly feedId: number;
    readonly slot: number;
}

export interface FeedRefreshInput extends RefreshTarget {
    readonly feedUrl: string;
    readonly siteUrl: string | null;
    readonly etag: string | null;
    readonly lastModified: string | null;
    readonly subscriptionFilters: readonly {
        readonly userId: number;
        readonly filterRevision: number;
        readonly rules: SubscriptionFilterRules;
    }[];
}

export interface ProcessedRefreshEntry {
    readonly deduplicationKey: Uint8Array;
    readonly sourceId: string | null;
    readonly title: string;
    readonly url: string | null;
    readonly author: string | null;
    readonly publishedAt: number;
    readonly sourceUpdatedAt: number | null;
    /** The fields the feed provided; a refresh keeps the others. */
    readonly updateMask: {
        readonly title: boolean;
        readonly url: boolean;
        readonly author: boolean;
        readonly publishedAt: boolean;
        readonly sourceUpdatedAt: boolean;
        readonly content: boolean;
    };
    readonly content:
        | {
              readonly type: 'stored';
              readonly html: string;
              readonly hash: Uint8Array;
          }
        | { readonly type: 'empty' }
        | { readonly type: 'oversized' };
    /** The subscribers whose filter hides this entry. */
    readonly filteredUserIds: readonly number[];
}

interface RefreshCompletionBase {
    readonly etag: string | null;
    readonly lastModified: string | null;
    readonly nextRefreshAt?: number;
    /** Undefined preserves the previous hint, while null clears it. */
    readonly publisherRefreshIntervalMs?: number | null;
    readonly httpStatus: number;
    readonly durationMs?: number;
}

export interface RefreshSuccess extends RefreshCompletionBase {
    readonly type: 'success';
    readonly feedName?: string;
    readonly siteUrl?: string | null;
    /** Feed-advertised or site-derived candidate, not the selected source. */
    readonly faviconUrl?: string | null;
    readonly entries: readonly ProcessedRefreshEntry[];
}

export interface RefreshNotModified extends RefreshCompletionBase {
    readonly type: 'not_modified';
    readonly httpStatus: 304;
}

export interface RefreshFailure {
    readonly type: 'failure';
    readonly retryable: boolean;
    readonly markGone?: boolean;
    /**
     * Another feed found on the site after a 404 or 410. Undefined when no
     * check ran, null when the check found nothing.
     */
    readonly movedToUrl?: string | null;
    readonly retryAfterMs?: number;
    readonly errorClass: string;
    readonly errorMessage: string;
    readonly httpStatus?: number;
    readonly durationMs?: number;
}

export type RefreshProcessorResult =
    | RefreshSuccess
    | RefreshNotModified
    | RefreshFailure;

/** Fetches and parses a feed. Failures come back as a `RefreshFailure`. */
export type RefreshProcessor = (
    input: FeedRefreshInput,
) => Effect.Effect<RefreshProcessorResult>;

export interface CommitRefreshInput {
    readonly target: RefreshTarget;
    /** The filters the processor applied; the commit checks they are current. */
    readonly subscriptionFilterRevisions: readonly {
        readonly userId: number;
        readonly filterRevision: number;
    }[];
    readonly historyId: number;
    readonly completedAt: number;
    readonly etag: string | null;
    readonly lastModified: string | null;
    /** Null lets the repository calculate the adaptive successful schedule. */
    readonly nextRefreshAt: number | null;
    /** Undefined preserves the previous hint, while null clears it. */
    readonly publisherRefreshIntervalMs?: number | null;
    readonly httpStatus: number;
    readonly durationMs: number | null;
    readonly notModified: boolean;
    readonly feedName?: string;
    readonly siteUrl?: string | null;
    /** Feed-advertised or site-derived candidate, not the selected source. */
    readonly faviconUrl?: string | null;
    readonly entries: readonly ProcessedRefreshEntry[];
}

export interface RecordRefreshFailureInput {
    readonly target: RefreshTarget;
    readonly historyId: number;
    readonly failedAt: number;
    readonly markGone?: boolean;
    /** Undefined keeps the stored value; null clears it. */
    readonly movedToUrl?: string | null;
    readonly errorClass: string;
    readonly errorMessage: string;
    readonly httpStatus: number | null;
    readonly durationMs: number | null;
    /** Earliest next attempt the publisher asked for with Retry-After. */
    readonly retryAfterAt: number | null;
}
