import '@gfazioli/mantine-split-pane/styles.css';

import { Split } from '@gfazioli/mantine-split-pane';
import {
    AppShell,
    useComputedColorScheme,
    useMantineTheme,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import {
    useInfiniteQuery,
    useQuery,
    useQueryClient,
} from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Navigate, useNavigate, useSearchParams } from 'react-router';

import type { ReaderCategoryList, ReaderSubscriptionList } from '../api/reader';
import { ApplicationHeader } from '../components/ApplicationHeader';
import classes from '../components/reader/Reader.module.css';
import { ReaderEntryDetail } from '../components/reader/ReaderEntryDetail';
import { ReaderEntryList } from '../components/reader/ReaderEntryList';
import { ReaderSidebar } from '../components/reader/ReaderSidebar';
import { useDocumentTitle } from '../documentTitle';
import { shouldPrefetchEntryDetails } from '../networkHints';
import { authSessionQueryOptions } from '../queries/auth';
import {
    categoryListQueryOptions,
    entryDetailQueryOptions,
    entryListInfiniteQueryOptions,
    readerCountsQueryOptions,
    subscriptionListQueryOptions,
} from '../queries/reader';
import { useFeedListDensity } from '../readerPreferences';
import {
    parseReaderState,
    READER_PAGE_SIZE,
    type ReaderState,
    readerHref,
} from '../readerState';
import { useEntryActions } from './reader/useEntryActions';
import {
    flattenEntries,
    useEntryKeyboardNavigation,
} from './reader/useEntryKeyboardNavigation';
import { useNewEntryProbe } from './reader/useNewEntryProbe';

function firstError(...errors: Array<Error | null>): Error | null {
    return errors.find((error) => error !== null) ?? null;
}

const filterTitles = {
    all: 'All entries',
    unread: 'Unread entries',
    read: 'Read entries',
    favorites: 'Favorites',
} as const;

/** "Cloudflare Blog: Unread entries", "Technology", "Favorites", ... */
function entryListTitle(
    state: ReaderState,
    subscriptions: ReaderSubscriptionList['subscriptions'] | undefined,
    categories: ReaderCategoryList['categories'] | undefined,
): string {
    let scopeTitle: string = filterTitles[state.filter];
    if (state.feedId !== null) {
        const subscription = subscriptions?.find(
            (candidate) => candidate.feedId === state.feedId,
        );
        scopeTitle =
            subscription?.customFeedName ??
            subscription?.feedName ??
            'Feed entries';
    } else if (state.categoryId !== null) {
        scopeTitle =
            categories?.find((category) => category.id === state.categoryId)
                ?.name ?? 'Category entries';
    }

    return (state.feedId !== null || state.categoryId !== null) &&
        state.filter !== 'all'
        ? `${scopeTitle}: ${filterTitles[state.filter]}`
        : scopeTitle;
}

export function ReaderPage() {
    useDocumentTitle('Feeds');
    const [searchParams] = useSearchParams();
    const state = useMemo(() => parseReaderState(searchParams), [searchParams]);
    const navigate = useNavigate();
    const queryClient = useQueryClient();
    const [navbarOpened, navbar] = useDisclosure(false);
    const [addFeedOpened, addFeedModal] = useDisclosure(false);
    const [feedListDensity] = useFeedListDensity();
    const colorScheme = useComputedColorScheme('light');
    const theme = useMantineTheme();

    const listScope = useMemo(
        () => ({
            feedId: state.feedId,
            categoryId: state.categoryId,
            filter: state.filter,
            orderBy: state.orderBy,
            pageSize: READER_PAGE_SIZE,
        }),
        [state.feedId, state.categoryId, state.filter, state.orderBy],
    );
    const sessionQuery = useQuery(authSessionQueryOptions);
    const categoriesQuery = useQuery(categoryListQueryOptions);
    const subscriptionsQuery = useQuery(subscriptionListQueryOptions);
    const countsQuery = useQuery(readerCountsQueryOptions);
    const entryListQuery = useInfiniteQuery(
        entryListInfiniteQueryOptions(listScope),
    );
    const listEntries = useMemo(
        () => flattenEntries(entryListQuery.data?.pages ?? []),
        [entryListQuery.data],
    );
    const refetchEntryList = entryListQuery.refetch;
    const { newEntryCount, showNewEntries } = useNewEntryProbe(
        listScope,
        listEntries,
        refetchEntryList,
    );

    const entryDetailQuery = useQuery({
        ...entryDetailQueryOptions(state.entryId ?? 1),
        enabled:
            state.entryId !== null &&
            sessionQuery.data?.authenticated !== false,
    });
    const [returnFocusEntryId, setReturnFocusEntryId] = useState<number | null>(
        null,
    );

    const prefetchEntry = useCallback(
        (entryId: number) => {
            if (!shouldPrefetchEntryDetails()) {
                return;
            }

            void queryClient.prefetchQuery(entryDetailQueryOptions(entryId));
        },
        [queryClient],
    );

    // The list already holds the title, feed, and flags of the selected entry,
    // so the detail pane paints its header before the detail request lands.
    const previewEntry = useMemo(
        () =>
            state.entryId === null
                ? undefined
                : listEntries.find((entry) => entry.id === state.entryId),
        [listEntries, state.entryId],
    );

    // Hovering or focusing a row prefetches that row only. Keyboard and touch
    // navigation never hover, so the open entry's neighbours are fetched ahead
    // of the next J or K press. Cached entries are skipped by staleTime.
    useEffect(() => {
        if (state.entryId === null) {
            return;
        }
        const index = listEntries.findIndex(
            (entry) => entry.id === state.entryId,
        );
        if (index === -1) {
            return;
        }
        const neighbours = [listEntries[index - 1], listEntries[index + 1]];
        for (const neighbour of neighbours) {
            if (neighbour !== undefined) {
                prefetchEntry(neighbour.id);
            }
        }
    }, [listEntries, prefetchEntry, state.entryId]);

    const entryActions = useEntryActions(state.entryId, entryDetailQuery.data);
    useEntryKeyboardNavigation(state, listEntries, entryListQuery);

    // Stable callbacks keep the memoized list, detail, and sidebar from
    // re-rendering when unrelated page state changes.
    const { hasNextPage, isFetchingNextPage, fetchNextPage } = entryListQuery;
    const loadMoreEntries = useCallback(() => {
        if (hasNextPage && !isFetchingNextPage) {
            void fetchNextPage();
        }
    }, [fetchNextPage, hasNextPage, isFetchingNextPage]);
    const retryEntryList = useCallback(() => {
        void refetchEntryList();
    }, [refetchEntryList]);
    const restoreFocusHandled = useCallback(
        () => setReturnFocusEntryId(null),
        [],
    );
    const refetchEntryDetail = entryDetailQuery.refetch;
    const retryEntryDetail = useCallback(() => {
        void refetchEntryDetail();
    }, [refetchEntryDetail]);
    const refetchCategories = categoriesQuery.refetch;
    const refetchSubscriptions = subscriptionsQuery.refetch;
    const refetchCounts = countsQuery.refetch;
    const retrySidebar = useCallback(() => {
        void refetchCategories();
        void refetchSubscriptions();
        void refetchCounts();
    }, [refetchCategories, refetchCounts, refetchSubscriptions]);

    const { forgetOpenedEntry } = entryActions;
    const backToList = useCallback(() => {
        setReturnFocusEntryId(state.entryId);
        forgetOpenedEntry();
        void navigate(readerHref(state, { entryId: null }));
    }, [forgetOpenedEntry, navigate, state]);
    const setSummarize = useCallback(
        (summarize: boolean) => void navigate(readerHref(state, { summarize })),
        [navigate, state],
    );

    if (sessionQuery.data !== undefined && !sessionQuery.data.authenticated) {
        return <Navigate to="/login" replace />;
    }

    const subscriptions = subscriptionsQuery.data?.subscriptions;

    const entryOpen = state.entryId !== null;

    return (
        <AppShell
            className={classes.shell}
            // On a phone, an open entry's toolbar (with Back) replaces the
            // app header, so the article gets one bar instead of two.
            header={{ height: { base: entryOpen ? 0 : 52, sm: 0 } }}
            navbar={{
                // 56px rail + 1px line, plus the feed library.
                width: { base: 'min(88vw, 320px)', sm: 337 },
                breakpoint: 'sm',
                collapsed: { mobile: !navbarOpened },
            }}
            padding={0}
        >
            <ApplicationHeader
                activePage="reader"
                hasSidebar
                hideMobileHeader={entryOpen}
                navbarOpened={navbarOpened}
                onNavbarToggle={navbar.toggle}
                sidebar={
                    <ReaderSidebar
                        addFeedOpened={addFeedOpened}
                        categories={categoriesQuery.data?.categories}
                        counts={countsQuery.data}
                        error={firstError(
                            categoriesQuery.error,
                            subscriptionsQuery.error,
                            countsQuery.error,
                        )}
                        isPending={
                            categoriesQuery.isPending ||
                            subscriptionsQuery.isPending ||
                            countsQuery.isPending
                        }
                        onCloseAddFeed={addFeedModal.close}
                        onNavigate={navbar.close}
                        onOpenAddFeed={addFeedModal.open}
                        onRetry={retrySidebar}
                        state={state}
                        subscriptions={subscriptions}
                    />
                }
                sidebarLabel="Feed library"
            />

            <AppShell.Main className={classes.main}>
                <Split
                    /* Since v4, resizers between panes are opt-in. */
                    autoResizers
                    className={classes.readerGrid}
                    color={
                        colorScheme === 'dark'
                            ? theme.colors.dark[5]
                            : undefined
                    }
                    data-detail={state.entryId !== null || undefined}
                    radius="xs"
                    size="sm"
                    spacing={0}
                >
                    <Split.Pane
                        className={classes.listPaneContainer}
                        initialWidth="40%"
                        minWidth={300}
                    >
                        <ReaderEntryList
                            density={feedListDensity}
                            entries={listEntries}
                            newEntryCount={newEntryCount}
                            scopeTitle={entryListTitle(
                                state,
                                subscriptions,
                                categoriesQuery.data?.categories,
                            )}
                            error={entryListQuery.error}
                            hasNextPage={entryListQuery.hasNextPage}
                            isFetching={entryListQuery.isFetching}
                            isFetchingNextPage={
                                entryListQuery.isFetchingNextPage
                            }
                            isPending={entryListQuery.isPending}
                            onAddFirstFeed={
                                subscriptions?.length === 0
                                    ? addFeedModal.open
                                    : undefined
                            }
                            onLoadMore={loadMoreEntries}
                            onShowNewEntries={showNewEntries}
                            onPrefetchEntry={prefetchEntry}
                            onRestoreFocusHandled={restoreFocusHandled}
                            onRetry={retryEntryList}
                            restoreFocusEntryId={returnFocusEntryId}
                            state={state}
                            total={
                                entryListQuery.data?.pages[0]?.total ??
                                undefined
                            }
                        />
                    </Split.Pane>
                    <Split.Pane className={classes.detailPaneContainer} grow>
                        <ReaderEntryDetail
                            archivePending={entryActions.archivePending}
                            entry={entryDetailQuery.data}
                            error={entryDetailQuery.error}
                            isFetching={entryDetailQuery.isFetching}
                            isPending={entryDetailQuery.isPending}
                            onBack={backToList}
                            onRetry={retryEntryDetail}
                            onSetArchived={entryActions.setArchived}
                            onSetRead={entryActions.setRead}
                            onSetStarred={entryActions.setStarred}
                            onSetSummarize={setSummarize}
                            previewEntry={previewEntry}
                            readPending={entryActions.readPending}
                            selected={state.entryId !== null}
                            starPending={entryActions.starPending}
                            summarize={state.summarize}
                        />
                    </Split.Pane>
                </Split>
            </AppShell.Main>
        </AppShell>
    );
}
