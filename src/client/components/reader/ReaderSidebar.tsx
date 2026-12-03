import {
    ActionIcon,
    Alert,
    AppShell,
    Badge,
    Button,
    ScrollArea,
    Stack,
    Text,
    TextInput,
    Tooltip,
} from '@mantine/core';
import {
    IconBook,
    IconCheckbox,
    IconInbox,
    IconPlus,
    IconSearch,
    IconStar,
    type TablerIcon,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
    memo,
    useCallback,
    useDeferredValue,
    useEffect,
    useMemo,
    useRef,
    useState,
} from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';

import type {
    ReaderCategoryList,
    ReaderCounts,
    ReaderSubscriptionList,
} from '../../api/reader';
import type { ManagedCategory } from '../../api/subscriptions';
import { subscriptionManagementQueryOptions } from '../../queries/subscriptions';
import { type ReaderState, readerHref } from '../../readerState';
import { ApplicationSidebarHeader } from '../ApplicationPage';
import { AddFeedModal } from './AddFeedModal';
import classes from './ReaderSidebar.module.css';
import { CategoryRow, FeedRow, rowKey } from './SidebarRows';
import { useCategoryShift } from './useCategoryShift';
import { useSidebarRows } from './useSidebarRows';

interface ReaderSidebarProps {
    readonly state: ReaderState;
    readonly categories: ReaderCategoryList['categories'] | undefined;
    readonly subscriptions: ReaderSubscriptionList['subscriptions'] | undefined;
    readonly counts: ReaderCounts | undefined;
    readonly isPending: boolean;
    readonly error: Error | null;
    readonly onRetry: () => void;
    readonly onNavigate?: () => void;
    // The reader page owns the add-feed modal so the empty entry list can
    // open it too.
    readonly addFeedOpened: boolean;
    readonly onOpenAddFeed: () => void;
    readonly onCloseAddFeed: () => void;
}

const filterLinks = [
    { label: 'All', icon: IconInbox, count: undefined, badge: 'default' },
    { label: 'Unread', icon: IconBook, count: 'unread', badge: 'filled' },
    { label: 'Read', icon: IconCheckbox, count: 'read', badge: 'default' },
    { label: 'Favorites', icon: IconStar, count: undefined, badge: 'default' },
] as const;

function FilterLink({
    label,
    icon: Icon,
    count,
    badgeVariant,
    state,
    onNavigate,
}: {
    readonly label: (typeof filterLinks)[number]['label'];
    readonly icon: TablerIcon;
    readonly count: number | undefined;
    readonly badgeVariant: 'filled' | 'default';
    readonly state: ReaderState;
    readonly onNavigate?: () => void;
}) {
    const filter = label.toLowerCase() as ReaderState['filter'];
    const active = state.filter === filter;

    return (
        <Link
            // The filter is the current item of its own set; "page" is kept
            // for the open feed or category, which can be active at the same
            // time.
            aria-current={active ? 'true' : undefined}
            className={`${classes.mainLink} ${active ? classes.activeFeed : ''}`}
            onClick={onNavigate}
            to={readerHref(state, { filter })}
        >
            <div className={classes.mainLinkInner}>
                <Icon className={classes.mainLinkIcon} size={20} stroke={1.5} />
                <span>{label}</span>
            </div>
            {count !== undefined && count > 0 && (
                <Badge
                    className={classes.mainLinkBadge}
                    size="sm"
                    variant={badgeVariant}
                >
                    {count}
                </Badge>
            )}
        </Link>
    );
}

const noCategories: readonly ManagedCategory[] = [];

// Space above every category but the first: a 1px rule with 4px on each
// side, counting the 1px gap under the row above (ReaderSidebar.module.css,
// .virtualCategoryRow).
const CATEGORY_SEPARATOR_SPACE = 8;

export const ReaderSidebar = memo(function ReaderSidebar({
    state,
    categories,
    subscriptions,
    counts,
    isPending,
    error,
    onRetry,
    onNavigate,
    addFeedOpened,
    onOpenAddFeed,
    onCloseAddFeed,
}: ReaderSidebarProps) {
    const navigate = useNavigate();
    const [search, setSearch] = useState('');
    // Typing stays responsive: the library list filters against a deferred
    // copy of the search, which React renders at a lower priority.
    const deferredSearch = useDeferredValue(search);
    const { rows, sortedCategories, noResults, setCategoryOpen } =
        useSidebarRows(
            categories,
            subscriptions,
            deferredSearch.trim().toLocaleLowerCase(),
        );

    const management = useQuery(subscriptionManagementQueryOptions);
    const displayedError = error ?? management.error;
    const managedCategories = management.data?.categories ?? noCategories;
    const managedByFeedId = useMemo(
        () =>
            new Map(
                (management.data?.subscriptions ?? []).map((subscription) => [
                    subscription.feedId,
                    subscription,
                ]),
            ),
        [management.data?.subscriptions],
    );

    // The add-feed bookmarklet opens /feeds?addFeedUrl=…; open the modal once
    // per URL it sends.
    const [searchParams] = useSearchParams();
    const bookmarkletFeedUrl = searchParams.get('addFeedUrl');
    const [handledBookmarkletUrl, setHandledBookmarkletUrl] = useState<
        string | null
    >(null);
    useEffect(() => {
        if (
            bookmarkletFeedUrl !== null &&
            bookmarkletFeedUrl !== handledBookmarkletUrl
        ) {
            onOpenAddFeed();
            setHandledBookmarkletUrl(bookmarkletFeedUrl);
        }
    }, [bookmarkletFeedUrl, handledBookmarkletUrl, onOpenAddFeed]);

    const viewportRef = useRef<HTMLDivElement>(null);
    const estimateRowSize = useCallback(
        (index: number) =>
            // 30px rows plus the 1px gap under each.
            rows[index]?.kind !== 'category'
                ? 31
                : index === 0
                  ? 31
                  : CATEGORY_SEPARATOR_SPACE + 31,
        [rows],
    );
    const getRowKey = useCallback(
        (index: number) => {
            const row = rows[index];
            return row === undefined ? index : rowKey(row);
        },
        [rows],
    );
    const virtualizer = useVirtualizer({
        count: rows.length,
        estimateSize: estimateRowSize,
        getItemKey: getRowKey,
        getScrollElement: () => viewportRef.current,
        overscan: 8,
        // Gives the first render a window of rows instead of the whole
        // library; the real viewport rect replaces it once it mounts.
        initialRect: { width: 364, height: 800 },
    });
    const { shift, startShift, rowMotion } = useCategoryShift(
        rows,
        virtualizer,
    );
    const toggleCategory = useCallback(
        (categoryId: number, open: boolean) => {
            setCategoryOpen(categoryId, open);
            startShift(categoryId, open);
        },
        [setCategoryOpen, startShift],
    );

    const measureRow = useCallback(
        (element: HTMLDivElement | null) => {
            if (element !== null) virtualizer.measureElement(element);
        },
        [virtualizer],
    );

    const leaveFeedHref = readerHref(state, {
        categoryId: null,
        entryId: null,
        feedId: null,
    });
    const leaveFeed = useCallback(() => {
        void navigate(leaveFeedHref);
    }, [leaveFeedHref, navigate]);

    return (
        <>
            <AddFeedModal
                categories={sortedCategories}
                categoriesPending={isPending && categories === undefined}
                close={onCloseAddFeed}
                initialFeedUrl={bookmarkletFeedUrl ?? undefined}
                opened={addFeedOpened}
            />
            <ApplicationSidebarHeader
                action={
                    <Tooltip label="Create feed or category" position="right">
                        <ActionIcon
                            aria-label="Create feed or category"
                            className={classes.addFeedAction}
                            onClick={onOpenAddFeed}
                            size="md"
                            variant="subtle"
                        >
                            <IconPlus size={16} stroke={1.7} />
                        </ActionIcon>
                    </Tooltip>
                }
                description={
                    subscriptions === undefined || subscriptions.length === 0
                        ? undefined
                        : `${subscriptions.length.toLocaleString()} ${subscriptions.length === 1 ? 'feed' : 'feeds'}`
                }
                title="Library"
            >
                <TextInput
                    aria-label="Search feeds"
                    classNames={{
                        input: classes.searchInput,
                        root: classes.searchRoot,
                    }}
                    leftSection={<IconSearch size={14} stroke={1.6} />}
                    leftSectionWidth={30}
                    mt="md"
                    onChange={(event) => setSearch(event.currentTarget.value)}
                    onKeyDown={(event) => {
                        if (event.key === 'Escape') setSearch('');
                    }}
                    placeholder="Filter library"
                    size="sm"
                    value={search}
                />
            </ApplicationSidebarHeader>

            <AppShell.Section>
                <div className={classes.mainLinks}>
                    {filterLinks.map((link) => (
                        <FilterLink
                            badgeVariant={link.badge}
                            count={
                                link.count === undefined
                                    ? undefined
                                    : counts?.[link.count]
                            }
                            icon={link.icon}
                            key={link.label}
                            label={link.label}
                            onNavigate={onNavigate}
                            state={state}
                        />
                    ))}
                </div>
            </AppShell.Section>

            <AppShell.Section>
                <Text className={classes.sectionLabel} c="dimmed" size="xs">
                    Feeds
                </Text>
            </AppShell.Section>

            <AppShell.Section
                className={classes.feedListScroll}
                component={ScrollArea}
                grow
                viewportRef={viewportRef}
            >
                <div className={classes.collections}>
                    {isPending && subscriptions === undefined && (
                        <Text c="dimmed" size="xs">
                            Loading feeds…
                        </Text>
                    )}
                    {displayedError !== null && (
                        <Alert color="red" title="Feeds unavailable">
                            <Stack gap="xs">
                                <Text size="sm">{displayedError.message}</Text>
                                <Button
                                    onClick={() => {
                                        onRetry();
                                        void management.refetch();
                                    }}
                                    size="xs"
                                    variant="light"
                                >
                                    Retry
                                </Button>
                            </Stack>
                        </Alert>
                    )}
                    {noResults ? (
                        <Text c="dimmed" pl="xs" pr="xs" size="xs">
                            No feeds match your search.
                        </Text>
                    ) : (
                        <div
                            style={{
                                height: virtualizer.getTotalSize(),
                                position: 'relative',
                            }}
                        >
                            {virtualizer.getVirtualItems().map((item) => {
                                const row = rows[item.index];
                                if (row === undefined) return null;
                                const categoryActive =
                                    row.kind === 'category' &&
                                    state.categoryId === row.categoryId &&
                                    state.feedId === null;
                                return (
                                    <div
                                        className={
                                            row.kind === 'feed'
                                                ? classes.virtualFeedRow
                                                : classes.virtualCategoryRow
                                        }
                                        data-index={item.index}
                                        data-motion={rowMotion(item.index)}
                                        data-run={
                                            shift === null
                                                ? undefined
                                                : shift.run % 2
                                        }
                                        data-separated={
                                            (row.kind === 'category' &&
                                                item.index > 0) ||
                                            undefined
                                        }
                                        key={item.key}
                                        ref={measureRow}
                                        style={{
                                            left: 0,
                                            position: 'absolute',
                                            right: 0,
                                            top: 0,
                                            transform: `translateY(${item.start}px)`,
                                            ...(shift !== null && {
                                                '--row-shift': `${
                                                    shift.opening
                                                        ? -shift.height
                                                        : shift.height
                                                }px`,
                                            }),
                                        }}
                                    >
                                        {row.kind === 'category' ? (
                                            <CategoryRow
                                                active={categoryActive}
                                                categoryId={row.categoryId}
                                                categoryName={row.categoryName}
                                                unreadCount={row.unreadCount}
                                                feedCount={row.feedCount}
                                                feedIds={row.feedIds}
                                                // A second click on the open
                                                // category leaves it.
                                                href={readerHref(state, {
                                                    categoryId: categoryActive
                                                        ? null
                                                        : row.categoryId,
                                                    feedId: null,
                                                })}
                                                onNavigate={onNavigate}
                                                onToggle={toggleCategory}
                                                opened={row.opened}
                                            />
                                        ) : (
                                            <FeedRow
                                                active={
                                                    state.feedId ===
                                                    row.subscription.feedId
                                                }
                                                categories={managedCategories}
                                                href={readerHref(state, {
                                                    feedId: row.subscription
                                                        .feedId,
                                                    categoryId: null,
                                                    filter: 'all',
                                                })}
                                                managed={managedByFeedId.get(
                                                    row.subscription.feedId,
                                                )}
                                                onLeaveFeed={leaveFeed}
                                                onNavigate={onNavigate}
                                                subscription={row.subscription}
                                            />
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}
                </div>
            </AppShell.Section>
        </>
    );
});
