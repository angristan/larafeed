import type { ManagedSubscription } from '../../api/subscriptions';

import { formatRelativeTime } from '../../formatTime';

export type SubscriptionStatus = 'healthy' | 'failing' | 'never' | 'gone';
export type SortField =
    | 'status'
    | 'name'
    | 'entries'
    | 'lastSuccess'
    | 'lastFailure';
export type SortDirection = 'asc' | 'desc';

export const defaultSortField: SortField = 'status';
export const defaultSortDirection: SortDirection = 'asc';

export const subscriptionStatusFilterOptions = [
    { label: 'Healthy', value: 'healthy' },
    { label: 'Failing', value: 'failing' },
    { label: 'Never refreshed', value: 'never' },
    { label: 'Gone', value: 'gone' },
] as const satisfies readonly {
    readonly label: string;
    readonly value: SubscriptionStatus;
}[];

export function getSubscriptionStatus(
    subscription: ManagedSubscription,
): SubscriptionStatus {
    if (subscription.isGone) return 'gone';
    if (
        subscription.consecutiveFailures > 0 ||
        subscription.refreshes[0]?.successful === false
    ) {
        return 'failing';
    }
    return subscription.lastSuccessfulRefreshAt === null ? 'never' : 'healthy';
}

/** What is wrong with a feed, in one line, or null when nothing is. */
export function subscriptionIssue(
    subscription: ManagedSubscription,
): string | null {
    if (subscription.movedToUrl !== null) return 'Moved to a new feed URL';
    const status = getSubscriptionStatus(subscription);
    if (status !== 'failing' && status !== 'gone') return null;
    return (
        subscription.lastErrorMessage ??
        subscription.lastErrorClass ??
        (status === 'gone'
            ? 'Feed is no longer available.'
            : `${subscription.consecutiveFailures.toLocaleString()} consecutive refresh failures`)
    );
}

export function displayName(subscription: ManagedSubscription): string {
    return subscription.customFeedName ?? subscription.feedName;
}

export function countLabel(count: number, singular: string, plural: string) {
    return `${count.toLocaleString()} ${count === 1 ? singular : plural}`;
}

export function nextSubscriptionSortDirection(
    currentField: SortField,
    currentDirection: SortDirection,
    nextField: SortField,
): SortDirection {
    if (nextField === currentField) return currentDirection;
    return nextField === 'name' || nextField === 'status' ? 'asc' : 'desc';
}

// Ascending status order puts the feeds that need a fix first.
const statusSortRank: Record<SubscriptionStatus, number> = {
    failing: 0,
    gone: 1,
    never: 2,
    healthy: 3,
};

export function compareSubscriptions(
    left: ManagedSubscription,
    right: ManagedSubscription,
    field: SortField,
    direction: SortDirection,
): number {
    const sign = direction === 'asc' ? 1 : -1;
    const byField =
        field === 'status'
            ? statusSortRank[getSubscriptionStatus(left)] -
              statusSortRank[getSubscriptionStatus(right)]
            : field === 'entries'
              ? left.entryCount - right.entryCount
              : field === 'lastSuccess'
                ? (left.lastSuccessfulRefreshAt ?? 0) -
                  (right.lastSuccessfulRefreshAt ?? 0)
                : field === 'lastFailure'
                  ? (left.lastFailedRefreshAt ?? 0) -
                    (right.lastFailedRefreshAt ?? 0)
                  : 0;
    if (byField !== 0) return sign * byField;
    // Names break ties, and sort the name field itself.
    const byName = displayName(left).localeCompare(displayName(right));
    return field === 'name' ? sign * byName : byName;
}

export function formatRelative(timestamp: number | null): string {
    return timestamp === null ? 'Never' : formatRelativeTime(timestamp);
}

// ISO-like "2025-01-31 14:05", the same in every locale, so refresh times
// line up in the tables.
const absoluteTimeFormatter = new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
});

export function formatAbsolute(timestamp: number | null): string {
    if (timestamp === null) return '—';
    return absoluteTimeFormatter.format(new Date(timestamp));
}
