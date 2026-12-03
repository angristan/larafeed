import { useCallback, useMemo, useState } from 'react';

import type {
    ReaderCategoryList,
    ReaderSubscriptionList,
} from '../../api/reader';
import type { SidebarRow } from './SidebarRows';

type Subscription = ReaderSubscriptionList['subscriptions'][number];

/**
 * Builds the library as one flat list of category and feed rows, so the
 * virtualized sidebar renders only the rows on screen. `search` must already
 * be trimmed and lower-cased.
 */
export function useSidebarRows(
    categories: ReaderCategoryList['categories'] | undefined,
    subscriptions: readonly Subscription[] | undefined,
    search: string,
) {
    const subscriptionsByCategory = useMemo(() => {
        const grouped = new Map<number, Subscription[]>();
        for (const subscription of subscriptions ?? []) {
            const name = subscription.customFeedName ?? subscription.feedName;
            if (search !== '' && !name.toLocaleLowerCase().includes(search)) {
                continue;
            }
            const group = grouped.get(subscription.categoryId);
            if (group === undefined) {
                grouped.set(subscription.categoryId, [subscription]);
            } else {
                group.push(subscription);
            }
        }
        return grouped;
    }, [search, subscriptions]);

    const sortedCategories = useMemo(
        () =>
            [...(categories ?? [])].sort((left, right) =>
                left.name.localeCompare(right.name),
            ),
        [categories],
    );

    const noResults =
        search !== '' &&
        [...subscriptionsByCategory.values()].every(
            (items) => items.length === 0,
        );

    const [categoryOpen, setCategoryOpenState] = useState<
        ReadonlyMap<number, boolean>
    >(new Map());
    const setCategoryOpen = useCallback((categoryId: number, open: boolean) => {
        setCategoryOpenState((current) => {
            const next = new Map(current);
            next.set(categoryId, open);
            return next;
        });
    }, []);

    const rows = useMemo(() => {
        const model: SidebarRow[] = [];
        for (const category of sortedCategories) {
            const categorySubscriptions =
                subscriptionsByCategory.get(category.id) ?? [];
            if (search !== '' && categorySubscriptions.length === 0) {
                continue;
            }
            const opened =
                categoryOpen.get(category.id) ??
                categorySubscriptions.length > 0;
            model.push({
                categoryId: category.id,
                categoryName: category.name,
                unreadCount: categorySubscriptions.reduce(
                    (total, subscription) => total + subscription.unreadCount,
                    0,
                ),
                feedCount: categorySubscriptions.length,
                feedIds: categorySubscriptions.map(
                    (subscription) => subscription.feedId,
                ),
                kind: 'category',
                opened,
            });
            if (!opened) continue;
            for (const subscription of categorySubscriptions) {
                model.push({ kind: 'feed', subscription });
            }
        }
        return model;
    }, [categoryOpen, search, sortedCategories, subscriptionsByCategory]);

    return { rows, sortedCategories, noResults, setCategoryOpen };
}
