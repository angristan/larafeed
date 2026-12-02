import type { ManagedSubscription } from '@shared/schemas/subscriptions';

type FeedHealthInput = Pick<
    ManagedSubscription,
    | 'consecutiveFailures'
    | 'isGone'
    | 'lastErrorClass'
    | 'lastSuccessfulRefreshAt'
    | 'movedToUrl'
    | 'refreshes'
>;

const causes: Readonly<Record<string, string>> = {
    FeedParseError: 'Not a feed',
    FeedTimeoutError: 'Timed out',
    FeedNetworkError: 'Unreachable',
    FeedSizeError: 'Too large',
    FeedPolicyError: 'Blocked URL',
};

const ranges = [
    ['day', 86_400_000],
    ['hour', 3_600_000],
    ['minute', 60_000],
] as const;

function age(milliseconds: number): string {
    for (const [unit, duration] of ranges) {
        const count = Math.floor(milliseconds / duration);
        if (count >= 1) return `${count} ${unit}${count === 1 ? '' : 's'}`;
    }
    return 'a moment';
}

/**
 * The short note the sidebar shows under a feed whose last refresh failed,
 * such as "HTTP 403 · updated 3 days ago". Returns null for a healthy feed.
 * `refreshes` is newest first, as the subscriptions API returns it.
 */
export function feedHealthNote(
    feed: FeedHealthInput,
    now: number,
): string | null {
    if (feed.consecutiveFailures === 0) return null;

    const status = feed.refreshes.find(
        (refresh) => !refresh.successful,
    )?.httpStatus;
    let cause: string;
    if (feed.movedToUrl !== null) cause = 'Moved';
    else if (feed.isGone) cause = 'Gone';
    else if (status !== undefined && status !== null && status >= 400)
        cause = `HTTP ${status}`;
    else cause = causes[feed.lastErrorClass ?? ''] ?? 'Refresh failed';

    const since =
        feed.lastSuccessfulRefreshAt === null
            ? 'never updated'
            : `updated ${age(Math.max(0, now - feed.lastSuccessfulRefreshAt))} ago`;
    return `${cause} · ${since}`;
}
