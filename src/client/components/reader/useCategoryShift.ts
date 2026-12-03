import type { Virtualizer } from '@tanstack/react-virtual';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { SidebarRow } from './SidebarRows';

interface CategoryShift {
    readonly categoryId: number;
    /** Height of the category's feed rows, in px. */
    readonly height: number;
    readonly opening: boolean;
    /** Alternates the animation name so a quick second toggle restarts it. */
    readonly run: number;
}

type RowMotion = 'enter' | 'shift';

/** Matches --ds-motion-standard, the length of the row animation. */
const CATEGORY_MOTION_MS = 180;

/** Height of a feed row before it is measured: 30px plus the 1px gap. */
const ESTIMATED_FEED_ROW = 31;

/**
 * Opening or closing a category slides the rows below it by the height of
 * its feeds (a FLIP: the list jumps to its new layout, then each row below
 * animates from its old place). Only `translate` and `opacity` animate, so
 * the browser does not lay the list out again on every frame.
 */
export function useCategoryShift(
    rows: readonly SidebarRow[],
    virtualizer: Virtualizer<HTMLDivElement, Element>,
) {
    const [shift, setShift] = useState<CategoryShift | null>(null);
    // Read when a category toggles, so `startShift` stays stable for the
    // memoized rows.
    const rowsRef = useRef(rows);
    rowsRef.current = rows;
    const shiftTimer = useRef<number | undefined>(undefined);
    useEffect(() => () => window.clearTimeout(shiftTimer.current), []);

    const startShift = useCallback(
        (categoryId: number, open: boolean) => {
            window.clearTimeout(shiftTimer.current);
            if (
                typeof window.matchMedia !== 'function' ||
                window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ) {
                setShift(null);
                return;
            }
            const current = rowsRef.current;
            const index = current.findIndex(
                (row) =>
                    row.kind === 'category' && row.categoryId === categoryId,
            );
            const category = current[index];
            if (category?.kind !== 'category' || category.feedCount === 0) {
                setShift(null);
                return;
            }
            const measurements = virtualizer.measurementsCache;
            // Closing: the feed rows are still measured. Opening: they are
            // not rendered yet, so use the size of the rows that are.
            let height: number;
            if (open) {
                const feedRow =
                    measurements.find(
                        (item) => current[item.index]?.kind === 'feed',
                    )?.size ?? ESTIMATED_FEED_ROW;
                height = category.feedCount * feedRow;
            } else {
                const first = measurements[index + 1];
                const last = measurements[index + category.feedCount];
                height =
                    first === undefined || last === undefined
                        ? category.feedCount * ESTIMATED_FEED_ROW
                        : last.end - first.start;
            }
            setShift((previous) => ({
                categoryId,
                height,
                opening: open,
                run: (previous?.run ?? 0) + 1,
            }));
            shiftTimer.current = window.setTimeout(
                () => setShift(null),
                CATEGORY_MOTION_MS,
            );
        },
        [virtualizer],
    );

    const shiftFrom =
        shift === null
            ? -1
            : rows.findIndex(
                  (row) =>
                      row.kind === 'category' &&
                      row.categoryId === shift.categoryId,
              );
    const shiftFromRow = rows[shiftFrom];
    const enteringFeeds =
        shift?.opening === true && shiftFromRow?.kind === 'category'
            ? shiftFromRow.feedCount
            : 0;
    const rowMotion = (index: number): RowMotion | undefined => {
        if (shift === null || shiftFrom < 0 || index <= shiftFrom)
            return undefined;
        return index <= shiftFrom + enteringFeeds ? 'enter' : 'shift';
    };

    return { shift, startShift, rowMotion };
}
