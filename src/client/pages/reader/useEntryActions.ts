import { useCallback, useEffect, useRef } from 'react';

import type { ReaderEntry } from '../../api/reader';
import {
    notifyActionError,
    notifyDone,
} from '../../components/reader/actionNotifications';
import { useEntryInteractionMutations } from '../../queries/readerMutations';

/**
 * Read, favorite and archive actions for the open entry, with their error
 * notifications. Opening an unread entry marks it read once.
 */
export function useEntryActions(
    entryId: number | null,
    entry: ReaderEntry | undefined,
) {
    // The mutation hooks need an id even when no entry is open.
    const mutations = useEntryInteractionMutations(entryId ?? 1);
    // mutate is stable for the life of the page, unlike the mutation results.
    const markEntryRead = mutations.read.mutate;
    const markEntryStarred = mutations.star.mutate;
    const markEntryArchived = mutations.archive.mutate;

    const openedEntry = useRef<number | null>(null);
    useEffect(() => {
        if (openedEntry.current === entryId) {
            return;
        }
        // Closing or switching ends the visit, even while the next entry loads.
        if (entry?.id !== entryId) {
            openedEntry.current = null;
            return;
        }

        // Record the visit even if there's nothing to mark. A manual unread
        // should stick until the next visit.
        openedEntry.current = entryId;
        if (entry.read) {
            return;
        }

        markEntryRead(true, {
            onError: (mutationError) =>
                notifyActionError(
                    'Could not mark the entry as read',
                    mutationError,
                ),
        });
    }, [entry, markEntryRead, entryId]);

    // Read and favorite changes show in the toolbar and list, so only
    // failures get a toast. Archive has no visible marker, so it is
    // confirmed.
    const setRead = useCallback(
        (read: boolean) =>
            markEntryRead(read, {
                onError: (mutationError) =>
                    notifyActionError(
                        read
                            ? 'Could not mark the entry as read'
                            : 'Could not mark the entry as unread',
                        mutationError,
                    ),
            }),
        [markEntryRead],
    );
    const setStarred = useCallback(
        (starred: boolean) =>
            markEntryStarred(starred, {
                onError: (mutationError) =>
                    notifyActionError(
                        starred
                            ? 'Could not add the entry to favorites'
                            : 'Could not remove the entry from favorites',
                        mutationError,
                    ),
            }),
        [markEntryStarred],
    );
    const setArchived = useCallback(
        (archived: boolean) =>
            markEntryArchived(archived, {
                onSuccess: () =>
                    notifyDone(archived ? 'Entry archived' : 'Entry restored'),
                onError: (mutationError) =>
                    notifyActionError(
                        archived
                            ? 'Could not archive the entry'
                            : 'Could not restore the entry',
                        mutationError,
                    ),
            }),
        [markEntryArchived],
    );

    return {
        setRead,
        setStarred,
        setArchived,
        readPending: mutations.read.isPending,
        starPending: mutations.star.isPending,
        archivePending: mutations.archive.isPending,
    };
}
