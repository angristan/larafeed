import { Effect } from 'effect';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
    listEntries as fetchEntryPage,
    type ReaderEntryPage,
} from '../../api/reader';
import { latestIngestion } from '../../entryIngestion';
import type { ReaderEntryListScope } from '../../queries/reader';

const PROBE_INTERVAL_MS = 15_000;

/**
 * Counts entries that arrived since the list loaded.
 *
 * The list skips the focus refetch (it would replay every loaded page), so a
 * refocus sends a one-entry probe instead. The probe asks only for entries
 * ingested after the newest cached one, so its total is the new entry count
 * and the server counts new rows instead of the whole scope.
 */
export function useNewEntryProbe(
    listScope: ReaderEntryListScope,
    listEntries: ReaderEntryPage['entries'],
    refetchEntryList: () => Promise<{ readonly status: string }>,
) {
    const [newEntryCount, setNewEntryCount] = useState(0);
    const lastProbeAt = useRef(0);
    const latestIngested = useMemo(
        () => latestIngestion(listEntries),
        [listEntries],
    );

    // biome-ignore lint/correctness/useExhaustiveDependencies: the pending-refresh hint resets whenever the list scope changes
    useEffect(() => {
        setNewEntryCount(0);
        lastProbeAt.current = 0;
    }, [listScope]);

    useEffect(() => {
        const probe = () => {
            if (
                document.visibilityState !== 'visible' ||
                latestIngested === undefined ||
                Date.now() - lastProbeAt.current < PROBE_INTERVAL_MS
            ) {
                return;
            }
            lastProbeAt.current = Date.now();
            void Effect.runPromise(
                fetchEntryPage({
                    ...listScope,
                    orderBy: 'created_at',
                    cursor: null,
                    pageSize: 1,
                    // A refresh stores its completion time as the created_at
                    // of every entry it adds, so one millisecond later skips
                    // the newest cached refresh. A second refresh completing
                    // in that same millisecond is missed until a reload.
                    createdFrom: latestIngested.createdAt + 1,
                }),
            )
                .then((page) => {
                    const discovered = page.total ?? 0;
                    if (discovered > 0) {
                        setNewEntryCount((current) =>
                            Math.max(current, discovered),
                        );
                    }
                })
                .catch(() => undefined);
        };

        window.addEventListener('focus', probe);
        document.addEventListener('visibilitychange', probe);
        return () => {
            window.removeEventListener('focus', probe);
            document.removeEventListener('visibilitychange', probe);
        };
    }, [latestIngested, listScope]);

    // Refetching replays every loaded page sequentially with recomputed
    // cursors, so new entries land at their sorted position — including
    // mid-list backfills a top-of-list stitch could never place. Rows are
    // keyed by id and previous data is kept while fetching, so accepting
    // new entries never flashes skeletons or replays kept rows' animation.
    const showNewEntries = useCallback(() => {
        const pendingCount = newEntryCount;
        setNewEntryCount(0);
        void refetchEntryList().then((result) => {
            if (result.status === 'error') {
                setNewEntryCount((current) => Math.max(current, pendingCount));
            }
        });
    }, [newEntryCount, refetchEntryList]);

    return { newEntryCount, showNewEntries };
}
