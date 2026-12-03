import { Center, Loader, ScrollArea } from '@mantine/core';
import { useVirtualizer } from '@tanstack/react-virtual';
import { memo, useCallback, useRef } from 'react';

import type { ReaderEntryPage } from '../../api/reader';
import type { FeedListDensity } from '../../readerPreferences';
import { type ReaderState, readerHref } from '../../readerState';
import { EntryListHeader } from './EntryListHeader';
import {
    EmptyEntryList,
    EntryListError,
    EntryListSkeleton,
} from './EntryListStates';
import {
    useLoadMoreSentinel,
    useRestoreEntryFocus,
    useScrollToSelection,
    useScrollToTopOnScopeChange,
} from './entryListHooks';
import classes from './Reader.module.css';
import { ReaderEntryRow } from './ReaderEntryRow';

interface ReaderEntryListProps {
    readonly density: FeedListDensity;
    readonly state: ReaderState;
    readonly scopeTitle: string;
    readonly entries: ReaderEntryPage['entries'];
    readonly total: number | undefined;
    readonly isPending: boolean;
    readonly isFetching: boolean;
    readonly isFetchingNextPage: boolean;
    readonly hasNextPage: boolean;
    readonly newEntryCount: number;
    readonly error: Error | null;
    readonly onRetry: () => void;
    readonly onPrefetchEntry: (entryId: number) => void;
    readonly onLoadMore: () => void;
    readonly onShowNewEntries: () => void;
    readonly restoreFocusEntryId: number | null;
    readonly onRestoreFocusHandled: () => void;
    // Set only when the user has no subscriptions yet.
    readonly onAddFirstFeed?: () => void;
}

// The list header overlays the top of the scroll viewport; the virtualizer
// must reserve that space so scrollToIndex keeps rows clear of it.
const LIST_HEADER_HEIGHT = 57;

// Row heights from Reader.module.css (min-height plus the 1px separator).
const estimateEntrySize = (density: FeedListDensity): number => {
    switch (density) {
        case 'compact':
            return 45;
        case 'spacious':
            return 73;
        default:
            return 65;
    }
};

export const ReaderEntryList = memo(function ReaderEntryList({
    density,
    state,
    scopeTitle,
    entries,
    total,
    isPending,
    isFetching,
    isFetchingNextPage,
    hasNextPage,
    newEntryCount,
    error,
    onRetry,
    onPrefetchEntry,
    onLoadMore,
    onShowNewEntries,
    restoreFocusEntryId,
    onRestoreFocusHandled,
    onAddFirstFeed,
}: ReaderEntryListProps) {
    const viewport = useRef<HTMLDivElement>(null);

    const virtualizer = useVirtualizer({
        count: entries.length,
        getScrollElement: () => viewport.current,
        estimateSize: () => estimateEntrySize(density),
        overscan: 6,
        paddingStart: LIST_HEADER_HEIGHT,
        scrollPaddingStart: LIST_HEADER_HEIGHT,
        // Gives server-rendered markup a first window of rows; the real
        // viewport rect replaces it once the scroll element mounts.
        initialRect: { width: 1024, height: 640 },
    });

    const scopeKey = `${state.feedId}:${state.categoryId}:${state.filter}:${state.orderBy}`;
    useScrollToTopOnScopeChange(scopeKey, viewport);
    useScrollToSelection(state.entryId, entries, virtualizer);
    useRestoreEntryFocus(
        restoreFocusEntryId,
        entries,
        virtualizer,
        onRestoreFocusHandled,
    );
    const sentinel = useLoadMoreSentinel(hasNextPage, onLoadMore, viewport);

    const showNewEntries = useCallback(() => {
        const target = viewport.current;
        const reduceMotion = window.matchMedia(
            '(prefers-reduced-motion: reduce)',
        ).matches;
        target?.scrollTo({
            top: 0,
            behavior:
                reduceMotion || target.scrollTop > 3_000 ? 'instant' : 'smooth',
        });
        onShowNewEntries();
    }, [onShowNewEntries]);

    return (
        <section
            aria-busy={isPending || isFetching}
            aria-label={scopeTitle}
            className={classes.entryList}
            data-density={density}
        >
            <EntryListHeader
                newEntryCount={newEntryCount}
                onShowNewEntries={showNewEntries}
                refreshing={isFetching && !isPending && !isFetchingNextPage}
                scopeTitle={scopeTitle}
                state={state}
                total={total}
            />

            <ScrollArea
                className={classes.entryListScroll}
                classNames={{
                    scrollbar: classes.readerScrollbar,
                    thumb: classes.readerScrollbarThumb,
                    viewport: classes.entryListViewport,
                }}
                viewportRef={viewport}
            >
                <div className={classes.entryScrollContent}>
                    {isPending && <EntryListSkeleton />}

                    {error !== null && entries.length === 0 && (
                        <EntryListError error={error} onRetry={onRetry} />
                    )}

                    {!isPending && error === null && entries.length === 0 && (
                        <EmptyEntryList
                            filter={state.filter}
                            onAddFirstFeed={onAddFirstFeed}
                        />
                    )}

                    {entries.length > 0 && (
                        <ul
                            className={classes.entriesList}
                            style={{
                                height: `${virtualizer.getTotalSize()}px`,
                            }}
                        >
                            {virtualizer
                                .getVirtualItems()
                                .map((virtualItem) => {
                                    const entry = entries[virtualItem.index];
                                    if (entry === undefined) {
                                        return null;
                                    }
                                    return (
                                        <li
                                            className={classes.entryItem}
                                            data-index={virtualItem.index}
                                            key={entry.id}
                                            ref={virtualizer.measureElement}
                                            style={{
                                                position: 'absolute',
                                                top: 0,
                                                left: 0,
                                                width: '100%',
                                                transform: `translateY(${virtualItem.start}px)`,
                                            }}
                                        >
                                            <ReaderEntryRow
                                                active={
                                                    state.entryId === entry.id
                                                }
                                                entry={entry}
                                                href={readerHref(state, {
                                                    entryId: entry.id,
                                                })}
                                                onPrefetchEntry={
                                                    onPrefetchEntry
                                                }
                                            />
                                        </li>
                                    );
                                })}
                        </ul>
                    )}
                    {hasNextPage && (
                        <div
                            aria-hidden="true"
                            className={classes.listSentinel}
                            ref={sentinel}
                        />
                    )}
                    {isFetchingNextPage && (
                        <Center className={classes.listLoadingMore}>
                            <Loader
                                aria-label="Loading more entries"
                                size="xs"
                            />
                        </Center>
                    )}
                </div>
            </ScrollArea>
        </section>
    );
});
