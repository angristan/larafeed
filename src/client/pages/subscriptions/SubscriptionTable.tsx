import { Table, Text, UnstyledButton } from '@mantine/core';
import {
    IconArrowNarrowDown,
    IconArrowNarrowUp,
    IconChevronRight,
} from '@tabler/icons-react';
import { memo, type ReactNode } from 'react';

import type { ManagedSubscription } from '../../api/subscriptions';
import { FeedFavicon } from '../../components/reader/FeedFavicon';
import classes from '../SubscriptionsPage.module.css';
import {
    displayName,
    formatAbsolute,
    formatRelative,
    getSubscriptionStatus,
    type SortDirection,
    type SortField,
    type SubscriptionStatus,
    subscriptionIssue,
} from './subscriptionStatus';

const statusLabels = {
    healthy: 'Healthy',
    failing: 'Failing',
    never: 'Never refreshed',
    gone: 'Gone',
} as const satisfies Record<SubscriptionStatus, string>;

/** A dot and a word: quieter than a badge on every row of a long table. */
export function StatusLabel({
    status,
}: {
    readonly status: SubscriptionStatus;
}) {
    return (
        <span className={classes.statusLabel} data-status={status}>
            <span className={classes.statusText}>{statusLabels[status]}</span>
        </span>
    );
}

// A memoized row: typing in the search box or opening the details drawer
// re-renders only the rows whose own props changed.
const SubscriptionAuditRow = memo(function SubscriptionAuditRow({
    subscription,
    expanded,
    onSelect,
}: {
    readonly subscription: ManagedSubscription;
    readonly expanded: boolean;
    readonly onSelect: (feedId: number) => void;
}) {
    const name = displayName(subscription);
    const status = getSubscriptionStatus(subscription);
    const issue = subscriptionIssue(subscription);
    const lastSuccess = subscription.lastSuccessfulRefreshAt;
    const entries = `${subscription.entryCount.toLocaleString()} entries`;
    return (
        // The whole row opens the drawer. The name is the row's button, so
        // keyboard and screen reader users reach it as one control, and its
        // click bubbles up to this handler.
        <Table.Tr
            className={classes.row}
            data-selected={expanded || undefined}
            onClick={(event) => {
                // A mouse drag that selects text is not a click on the row.
                if (
                    event.detail > 0 &&
                    window.getSelection()?.isCollapsed === false
                ) {
                    return;
                }
                onSelect(subscription.feedId);
            }}
        >
            <Table.Td className={classes.feedCell}>
                <div className={classes.feed}>
                    <FeedFavicon
                        isDark={subscription.faviconIsDark}
                        name={name}
                        size={20}
                        src={subscription.faviconUrl}
                    />
                    <div className={classes.feedText}>
                        <button
                            aria-expanded={expanded}
                            aria-haspopup="dialog"
                            aria-label={`View details for ${name}`}
                            className={classes.rowButton}
                            title={
                                subscription.customFeedName === null
                                    ? undefined
                                    : `Renamed from ${subscription.feedName}`
                            }
                            type="button"
                        >
                            {name}
                        </button>
                        {/* The second line of the phone layout. */}
                        <div className={classes.phoneMeta}>
                            {issue !== null ? (
                                <span
                                    className={classes.phoneIssue}
                                    data-status={status}
                                >
                                    {issue}
                                </span>
                            ) : (
                                [
                                    subscription.categoryName,
                                    entries,
                                    lastSuccess === null
                                        ? null
                                        : formatRelative(lastSuccess),
                                ]
                                    .filter((part) => part !== null)
                                    .join(' · ')
                            )}
                        </div>
                    </div>
                </div>
            </Table.Td>
            <Table.Td className={classes.categoryCell}>
                {subscription.categoryName}
            </Table.Td>
            <Table.Td className={classes.entriesCell}>
                {subscription.entryCount.toLocaleString()}
            </Table.Td>
            <Table.Td className={classes.statusCell}>
                <div className={classes.status}>
                    <StatusLabel status={status} />
                    {issue !== null && (
                        <span className={classes.issue} title={issue}>
                            {issue}
                        </span>
                    )}
                </div>
            </Table.Td>
            <Table.Td className={classes.timeCell}>
                <div className={classes.time}>
                    <time
                        dateTime={
                            lastSuccess === null
                                ? undefined
                                : new Date(lastSuccess).toISOString()
                        }
                        title={`Last success: ${formatAbsolute(lastSuccess)}\nLast failure: ${formatAbsolute(subscription.lastFailedRefreshAt)}`}
                    >
                        {formatRelative(lastSuccess)}
                    </time>
                    <IconChevronRight
                        aria-hidden="true"
                        className={classes.chevron}
                        size={16}
                        stroke={1.5}
                    />
                </div>
            </Table.Td>
        </Table.Tr>
    );
});

interface TableSort {
    readonly field: SortField;
    readonly direction: SortDirection;
    readonly onSort: (field: SortField) => void;
}

function SortableHeader({
    className,
    field,
    label,
    sort,
}: {
    readonly className?: string;
    readonly field: SortField;
    readonly label: string;
    readonly sort: TableSort | undefined;
}) {
    if (sort === undefined) {
        return <Table.Th className={className}>{label}</Table.Th>;
    }
    const active = sort.field === field;
    return (
        <Table.Th
            aria-sort={
                active
                    ? sort.direction === 'asc'
                        ? 'ascending'
                        : 'descending'
                    : undefined
            }
            className={className}
        >
            <UnstyledButton
                className={classes.sortButton}
                onClick={() => sort.onSort(field)}
            >
                {label}
                {active &&
                    (sort.direction === 'asc' ? (
                        <IconArrowNarrowUp
                            aria-label="Sorted ascending"
                            size={14}
                        />
                    ) : (
                        <IconArrowNarrowDown
                            aria-label="Sorted descending"
                            size={14}
                        />
                    ))}
            </UnstyledButton>
        </Table.Th>
    );
}

export function SubscriptionTable({
    emptyState,
    onSelect,
    selectedFeedId,
    sort,
    subscriptions,
}: {
    readonly emptyState?: ReactNode;
    readonly onSelect: (feedId: number) => void;
    readonly selectedFeedId: number | null;
    readonly sort?: TableSort;
    readonly subscriptions: readonly ManagedSubscription[];
}) {
    return (
        <Table
            className={`${classes.table} ${classes.auditTable}`}
            highlightOnHover
        >
            <Table.Thead>
                <Table.Tr>
                    <SortableHeader field="name" label="Feed" sort={sort} />
                    <Table.Th className={classes.categoryCell}>
                        Category
                    </Table.Th>
                    <SortableHeader
                        className={classes.entriesCell}
                        field="entries"
                        label="Entries"
                        sort={sort}
                    />
                    <SortableHeader
                        className={classes.statusCell}
                        field="status"
                        label="Status"
                        sort={sort}
                    />
                    <SortableHeader
                        className={classes.timeCell}
                        field="lastSuccess"
                        label="Last success"
                        sort={sort}
                    />
                </Table.Tr>
            </Table.Thead>
            <Table.Tbody>
                {subscriptions.length === 0 && (
                    <Table.Tr className={classes.emptyRow}>
                        <Table.Td colSpan={5}>
                            {emptyState ?? (
                                <Text c="dimmed" size="sm">
                                    No subscriptions match the current filters.
                                </Text>
                            )}
                        </Table.Td>
                    </Table.Tr>
                )}
                {subscriptions.map((subscription) => (
                    <SubscriptionAuditRow
                        expanded={selectedFeedId === subscription.feedId}
                        key={subscription.feedId}
                        onSelect={onSelect}
                        subscription={subscription}
                    />
                ))}
            </Table.Tbody>
        </Table>
    );
}
