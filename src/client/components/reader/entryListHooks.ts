import type { Virtualizer } from '@tanstack/react-virtual';
import { type RefObject, useEffect, useRef } from 'react';

import type { ReaderEntryPage } from '../../api/reader';

type Entries = ReaderEntryPage['entries'];
type EntryVirtualizer = Virtualizer<HTMLDivElement, Element>;

/** Scrolls back to the top when the feed, category, filter or order changes. */
export function useScrollToTopOnScopeChange(
    scopeKey: string,
    viewport: RefObject<HTMLDivElement | null>,
): void {
    const previousScope = useRef(scopeKey);
    useEffect(() => {
        if (previousScope.current === scopeKey) return;
        previousScope.current = scopeKey;
        viewport.current?.scrollTo({ top: 0, behavior: 'instant' });
    }, [scopeKey, viewport]);
}

/**
 * Scrolls to the selected row only when the selection changes or the list
 * first loads with a selection (deep link). Refetches can shift the row's
 * index when new entries arrive above it, and scrolling then would yank the
 * user's scroll position.
 */
export function useScrollToSelection(
    selectedEntryId: number | null,
    entries: Entries,
    virtualizer: EntryVirtualizer,
): void {
    const previousSelection = useRef<number | null>(selectedEntryId);
    const selectionScrollPending = useRef(selectedEntryId !== null);

    useEffect(() => {
        if (selectedEntryId === null) {
            previousSelection.current = null;
            selectionScrollPending.current = false;
            return;
        }
        // Persist the pending request on every selection change and clear it
        // only once the row is found or the selection is cleared, so history
        // navigation to an entry on a not-yet-loaded page still scrolls once
        // it arrives.
        if (previousSelection.current !== selectedEntryId) {
            previousSelection.current = selectedEntryId;
            selectionScrollPending.current = true;
        }
        if (!selectionScrollPending.current) {
            return;
        }
        const index = entries.findIndex(
            (entry) => entry.id === selectedEntryId,
        );
        if (index === -1) {
            return;
        }
        selectionScrollPending.current = false;
        virtualizer.scrollToIndex(index, { align: 'auto' });
    }, [selectedEntryId, entries, virtualizer]);
}

/** Scrolls to an entry and focuses its row, e.g. after closing the detail. */
export function useRestoreEntryFocus(
    entryId: number | null,
    entries: Entries,
    virtualizer: EntryVirtualizer,
    onHandled: () => void,
): void {
    useEffect(() => {
        if (entryId === null) {
            return;
        }
        const index = entries.findIndex((entry) => entry.id === entryId);
        if (index === -1) {
            return;
        }
        virtualizer.scrollToIndex(index, { align: 'center' });
        // On single-pane layouts the list pane is display:none while the
        // detail is open, so the row only mounts once the pane is visible
        // again; retry until then.
        let cancelled = false;
        let frame = 0;
        let attempts = 0;
        const focusWhenMounted = () => {
            if (cancelled) {
                return;
            }
            const row = document.getElementById(`reader-entry-${entryId}`);
            if (row !== null || attempts >= 180) {
                row?.focus();
                onHandled();
                return;
            }
            attempts += 1;
            frame = window.requestAnimationFrame(focusWhenMounted);
        };
        frame = window.requestAnimationFrame(focusWhenMounted);
        return () => {
            cancelled = true;
            window.cancelAnimationFrame(frame);
        };
    }, [entryId, entries, virtualizer, onHandled]);
}

/** Calls onLoadMore when the sentinel below the list scrolls into view. */
export function useLoadMoreSentinel(
    hasNextPage: boolean,
    onLoadMore: () => void,
    viewport: RefObject<HTMLDivElement | null>,
): RefObject<HTMLDivElement | null> {
    const sentinel = useRef<HTMLDivElement>(null);
    const loadMore = useRef(onLoadMore);
    loadMore.current = onLoadMore;

    useEffect(() => {
        const target = sentinel.current;
        if (
            target === null ||
            !hasNextPage ||
            typeof IntersectionObserver === 'undefined'
        ) {
            return;
        }

        const observer = new IntersectionObserver(
            (observed) => {
                if (observed.some((entry) => entry.isIntersecting)) {
                    loadMore.current();
                }
            },
            { root: viewport.current, rootMargin: '320px 0px' },
        );
        observer.observe(target);
        return () => observer.disconnect();
    }, [hasNextPage, viewport]);

    return sentinel;
}
