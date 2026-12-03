import { useEffect, useEffectEvent } from 'react';
import { useNavigate } from 'react-router';

import type { ReaderEntryPage } from '../../api/reader';
import { type ReaderState, readerHref } from '../../readerState';

type Entries = ReaderEntryPage['entries'];

/** Joins the loaded pages, dropping entries that moved across a page edge. */
export function flattenEntries(
    pages: readonly { readonly entries: Entries }[],
): Entries {
    const seen = new Set<number>();
    const flat: Entries[number][] = [];
    for (const page of pages) {
        for (const entry of page.entries) {
            if (!seen.has(entry.id)) {
                seen.add(entry.id);
                flat.push(entry);
            }
        }
    }
    return flat;
}

function isEditableTarget(target: EventTarget | null): boolean {
    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof HTMLElement && target.isContentEditable)
    );
}

interface EntryListPaging {
    readonly hasNextPage: boolean;
    readonly isFetchingNextPage: boolean;
    readonly fetchNextPage: () => Promise<{
        readonly data?: { readonly pages: readonly { entries: Entries }[] };
    }>;
}

/**
 * J opens the next entry and K the previous one. Past the last loaded entry,
 * J loads the next page first.
 */
export function useEntryKeyboardNavigation(
    state: ReaderState,
    listEntries: Entries,
    paging: EntryListPaging,
): void {
    const navigate = useNavigate();
    const openEntry = (entryId: number) =>
        void navigate(
            readerHref(state, { entryId, summarize: state.summarize }),
        );

    // An effect event reads the latest list and query state, so the window
    // listener is added once instead of after every render.
    const navigateList = useEffectEvent((event: KeyboardEvent) => {
        if (
            event.defaultPrevented ||
            event.metaKey ||
            event.ctrlKey ||
            event.altKey ||
            isEditableTarget(event.target)
        ) {
            return;
        }

        const key = event.key.toLowerCase();
        if ((key !== 'j' && key !== 'k') || listEntries.length === 0) {
            return;
        }

        const currentIndex = listEntries.findIndex(
            (entry) => entry.id === state.entryId,
        );
        const nextIndex =
            currentIndex === -1 ? 0 : currentIndex + (key === 'j' ? 1 : -1);
        if (nextIndex < 0) {
            return;
        }
        if (nextIndex >= listEntries.length) {
            if (paging.hasNextPage && !paging.isFetchingNextPage) {
                event.preventDefault();
                void paging.fetchNextPage().then((result) => {
                    const next = flattenEntries(result.data?.pages ?? []).at(
                        nextIndex,
                    );
                    if (next !== undefined) openEntry(next.id);
                });
            }
            return;
        }

        event.preventDefault();
        openEntry(listEntries[nextIndex].id);
    });

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => navigateList(event);
        window.addEventListener('keydown', onKeyDown);
        return () => window.removeEventListener('keydown', onKeyDown);
    }, []);
}
