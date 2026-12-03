import {
    ActionIcon,
    NavLink,
    Stack,
    Text,
    Tooltip,
    VisuallyHidden,
} from '@mantine/core';
import { IconAlertTriangle, IconChevronRight } from '@tabler/icons-react';
import { memo } from 'react';
import { Link } from 'react-router';

import type { ReaderSubscriptionList } from '../../api/reader';
import type {
    ManagedCategory,
    ManagedSubscription,
} from '../../api/subscriptions';
import { feedHealthNote } from '../../feedHealth';
import { CategoryActions } from './CategoryActions';
import { FeedActions } from './FeedActions';
import { FeedFavicon } from './FeedFavicon';
import classes from './ReaderSidebar.module.css';

export type SidebarRow =
    | {
          readonly kind: 'category';
          readonly categoryId: number;
          readonly categoryName: string;
          readonly opened: boolean;
          readonly unreadCount: number;
          readonly feedCount: number;
          readonly feedIds: readonly number[];
      }
    | {
          readonly kind: 'feed';
          readonly subscription: ReaderSubscriptionList['subscriptions'][number];
      };

export function rowKey(row: SidebarRow): string {
    return row.kind === 'category'
        ? `category-${row.categoryId}`
        : `feed-${row.subscription.feedId}`;
}

interface CategoryRowProps {
    readonly active: boolean;
    readonly categoryId: number;
    readonly categoryName: string;
    readonly unreadCount: number;
    readonly feedCount: number;
    readonly feedIds: readonly number[];
    readonly href: string;
    readonly opened: boolean;
    readonly onToggle: (categoryId: number, opened: boolean) => void;
    readonly onNavigate?: () => void;
}

// The row model is rebuilt whenever the library changes, which gives every
// category a new feedIds array with the same contents.
function sameCategoryRowProps(
    previous: CategoryRowProps,
    next: CategoryRowProps,
): boolean {
    for (const key of Object.keys(next) as (keyof CategoryRowProps)[]) {
        if (key === 'feedIds') continue;
        if (!Object.is(previous[key], next[key])) return false;
    }
    return (
        previous.feedIds.length === next.feedIds.length &&
        previous.feedIds.every(
            (feedId, index) => feedId === next.feedIds[index],
        )
    );
}

export const CategoryRow = memo(function CategoryRow({
    active,
    categoryId,
    categoryName,
    unreadCount,
    feedCount,
    feedIds,
    href,
    opened,
    onToggle,
    onNavigate,
}: CategoryRowProps) {
    const feedsId = `reader-category-${categoryId}-feeds`;

    return (
        <div
            className={`${classes.categoryRow} ${
                active ? classes.activeFeed : ''
            }`}
        >
            <ActionIcon
                aria-controls={feedsId}
                aria-expanded={opened}
                aria-label={`${opened ? 'Collapse' : 'Expand'} ${categoryName} feeds`}
                className={`${classes.categoryDisclosure} ${
                    opened ? classes.categoryDisclosureOpened : ''
                }`}
                color="gray"
                onClick={() => onToggle(categoryId, !opened)}
                size="xs"
                type="button"
                variant="subtle"
            >
                <IconChevronRight aria-hidden="true" size={16} stroke={1.8} />
            </ActionIcon>
            <NavLink
                active={active}
                aria-current={active ? 'page' : undefined}
                className={classes.categoryNavigation}
                component={Link}
                label={
                    <>
                        {categoryName}
                        <UnreadCountLabel count={unreadCount} />
                    </>
                }
                onClick={onNavigate}
                to={href}
            />
            <CategoryActions
                categoryId={categoryId}
                unreadCount={unreadCount}
                feedCount={feedCount}
                feedIds={feedIds}
                name={categoryName}
            />
        </div>
    );
}, sameCategoryRowProps);

// Rendered only while the tooltip is open, so rows do not format refresh
// dates on every render.
function FeedTooltipLabel({
    healthNote,
    name,
    managed,
}: {
    readonly healthNote: string | null;
    readonly name: string;
    readonly managed: ManagedSubscription | undefined;
}) {
    return (
        <Stack gap={2}>
            <Text fw={500} size="sm">
                {name}
            </Text>
            {healthNote !== null && (
                <Text className={classes.feedHealthTooltip} size="xs">
                    {healthNote}
                </Text>
            )}
            <Text c="dimmed" size="xs">
                {feedRefreshStatus(managed)}
            </Text>
        </Stack>
    );
}

// Every prop is a primitive or a reference that only changes with this
// feed's own data, so selecting another feed re-renders two rows at most.
export const FeedRow = memo(function FeedRow({
    active,
    categories,
    href,
    managed,
    onLeaveFeed,
    onNavigate,
    subscription,
}: {
    readonly active: boolean;
    readonly categories: readonly ManagedCategory[];
    readonly href: string;
    readonly managed: ManagedSubscription | undefined;
    readonly onLeaveFeed: () => void;
    readonly onNavigate?: () => void;
    readonly subscription: ReaderSubscriptionList['subscriptions'][number];
}) {
    const name = subscription.customFeedName ?? subscription.feedName;
    const healthNote =
        managed === undefined ? null : feedHealthNote(managed, Date.now());

    return (
        <Tooltip
            label={
                <FeedTooltipLabel
                    healthNote={healthNote}
                    managed={managed}
                    name={name}
                />
            }
            multiline
            openDelay={1000}
            position="right"
            withArrow
        >
            <div
                className={`${classes.collectionLink} ${
                    active ? classes.activeFeed : ''
                }`}
            >
                <div className={classes.feedRow}>
                    <Link
                        aria-current={active ? 'page' : undefined}
                        className={classes.feedNavigationLink}
                        onClick={onNavigate}
                        to={href}
                    >
                        <div className={classes.feedRowLeft}>
                            <FeedFavicon
                                isDark={subscription.faviconIsDark}
                                name={name}
                                size={16}
                                src={subscription.faviconUrl}
                            />
                            <span className={classes.feedLabel}>
                                <span className={classes.feedName}>{name}</span>
                                {healthNote !== null && (
                                    <span className={classes.feedHealth}>
                                        <IconAlertTriangle
                                            aria-hidden="true"
                                            size={13}
                                            stroke={1.75}
                                        />
                                        <VisuallyHidden>
                                            Refresh failing: {healthNote}
                                        </VisuallyHidden>
                                    </span>
                                )}
                            </span>
                            <UnreadCountLabel
                                count={subscription.unreadCount}
                            />
                        </div>
                    </Link>
                    <FeedActions
                        categories={categories}
                        managed={managed}
                        onUnsubscribed={active ? onLeaveFeed : undefined}
                        showCount
                        subscription={subscription}
                    />
                </div>
            </div>
        </Tooltip>
    );
});

const refreshTimeFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});

function feedRefreshStatus(
    subscription: ManagedSubscription | undefined,
): string {
    if (subscription?.lastAttemptAt === null || subscription === undefined) {
        return 'Never refreshed';
    }
    const timestamp = refreshTimeFormatter.format(
        new Date(subscription.lastAttemptAt),
    );
    if (subscription.movedToUrl !== null) {
        return 'Feed moved. Switch to the new URL in Subscriptions.';
    }
    return subscription.consecutiveFailures > 0
        ? `Last refresh failed ${timestamp}`
        : `Last refreshed ${timestamp}`;
}

/** Spoken after a feed or category name; the visible badge is aria-hidden. */
function UnreadCountLabel({ count }: { readonly count: number }) {
    if (count === 0) return null;
    return (
        <VisuallyHidden>{`, ${count.toLocaleString()} unread`}</VisuallyHidden>
    );
}
