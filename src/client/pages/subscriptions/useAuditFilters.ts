import { useDeferredValue, useMemo, useState } from 'react';

import type { ManagedSubscription } from '../../api/subscriptions';
import {
    compareSubscriptions,
    defaultSortDirection,
    defaultSortField,
    getSubscriptionStatus,
    nextSubscriptionSortDirection,
    type SortDirection,
    type SortField,
    type SubscriptionStatus,
} from './subscriptionStatus';

const flip = (direction: SortDirection): SortDirection =>
    direction === 'asc' ? 'desc' : 'asc';

/** Search, category, status and sort state of the feed audit table. */
export function useAuditFilters(subscriptions: readonly ManagedSubscription[]) {
    const [search, setSearch] = useState('');
    // The table filters against a deferred copy so typing stays responsive.
    const deferredSearch = useDeferredValue(search);
    const [category, setCategory] = useState('all');
    const [status, setStatus] = useState<SubscriptionStatus | 'all'>('all');
    const [sortField, setSortField] = useState<SortField>(defaultSortField);
    const [sortDirection, setSortDirection] =
        useState<SortDirection>(defaultSortDirection);

    const filtered = useMemo(() => {
        const normalized = deferredSearch.trim().toLocaleLowerCase();
        return subscriptions
            .filter((subscription) => {
                const name =
                    subscription.customFeedName ?? subscription.feedName;
                const matchesSearch =
                    normalized === '' ||
                    `${name} ${subscription.feedName} ${subscription.siteUrl ?? ''} ${subscription.feedUrl}`
                        .toLocaleLowerCase()
                        .includes(normalized);
                const matchesCategory =
                    category === 'all' ||
                    String(subscription.categoryId) === category;
                const matchesStatus =
                    status === 'all' ||
                    getSubscriptionStatus(subscription) === status;
                return matchesSearch && matchesCategory && matchesStatus;
            })
            .toSorted((left, right) =>
                compareSubscriptions(left, right, sortField, sortDirection),
            );
    }, [
        category,
        deferredSearch,
        sortDirection,
        sortField,
        status,
        subscriptions,
    ]);

    const onSortFieldChange = (nextField: SortField) => {
        setSortField(nextField);
        setSortDirection((currentDirection) =>
            nextSubscriptionSortDirection(
                sortField,
                currentDirection,
                nextField,
            ),
        );
    };

    // A click on the sorted column header flips its direction.
    const onSort = (field: SortField) => {
        if (field === sortField) {
            setSortDirection(flip);
            return;
        }
        onSortFieldChange(field);
    };

    const onReset = () => {
        setSearch('');
        setCategory('all');
        setStatus('all');
        setSortField(defaultSortField);
        setSortDirection(defaultSortDirection);
    };

    return {
        filtered,
        isFiltered: search !== '' || category !== 'all' || status !== 'all',
        search,
        onSearchChange: setSearch,
        category,
        onCategoryChange: setCategory,
        status,
        onStatusChange: setStatus,
        sortField,
        onSortFieldChange,
        sortDirection,
        onSortDirectionToggle: () => setSortDirection(flip),
        onSort,
        onReset,
    };
}

export type AuditFilters = ReturnType<typeof useAuditFilters>;
