import {
    ActionIcon,
    Button,
    Loader,
    Select,
    TextInput,
    Tooltip,
} from '@mantine/core';
import {
    IconAdjustmentsHorizontal,
    IconArrowNarrowDown,
    IconArrowNarrowUp,
    IconSearch,
} from '@tabler/icons-react';
import { useId, useState } from 'react';

import type { ManagedCategory } from '../../api/subscriptions';
import classes from '../SubscriptionsPage.module.css';
import {
    countLabel,
    defaultSortDirection,
    defaultSortField,
    type SortField,
    type SubscriptionStatus,
    subscriptionStatusFilterOptions,
} from './subscriptionStatus';
import type { AuditFilters } from './useAuditFilters';

const sortOptions = [
    { label: 'Status', value: 'status' },
    { label: 'Name', value: 'name' },
    { label: 'Entries', value: 'entries' },
    { label: 'Last success', value: 'lastSuccess' },
    { label: 'Last failure', value: 'lastFailure' },
] as const satisfies readonly {
    readonly label: string;
    readonly value: SortField;
}[];

/**
 * Search, filters and sort in one row above the table. Below 40rem the
 * filters fold behind a button so the feeds start on the first screen.
 */
export function AuditToolbar({
    categories,
    filters,
    isFetching,
    totalCount,
}: {
    readonly categories: readonly ManagedCategory[];
    readonly filters: AuditFilters;
    readonly isFetching: boolean;
    readonly totalCount: number;
}) {
    const { category, search, sortDirection, sortField, status } = filters;
    const filteredCount = filters.filtered.length;
    const [filtersOpen, setFiltersOpen] = useState(false);
    const filtersId = useId();
    // Search stays visible on a phone, so it does not count here.
    const hiddenFilterCount =
        Number(category !== 'all') +
        Number(status !== 'all') +
        Number(
            sortField !== defaultSortField ||
                sortDirection !== defaultSortDirection,
        );
    const filtersActive = search !== '' || hiddenFilterCount > 0;
    const feeds = (count: number) => countLabel(count, 'feed', 'feeds');

    return (
        <section aria-label="Filters" className={classes.toolbar}>
            <TextInput
                aria-label="Search feeds"
                className={classes.search}
                leftSection={<IconSearch aria-hidden="true" size={16} />}
                onChange={(event) =>
                    filters.onSearchChange(event.currentTarget.value)
                }
                placeholder="Search name or URL"
                value={search}
            />
            <Button
                aria-controls={filtersId}
                aria-expanded={filtersOpen}
                className={classes.filtersToggle}
                leftSection={<IconAdjustmentsHorizontal size={16} />}
                onClick={() => setFiltersOpen((open) => !open)}
                variant="default"
            >
                {hiddenFilterCount > 0
                    ? `Filters (${hiddenFilterCount})`
                    : 'Filters'}
            </Button>
            <div
                className={classes.filterControls}
                data-open={filtersOpen || undefined}
                id={filtersId}
            >
                <Select
                    allowDeselect={false}
                    aria-label="Category"
                    className={classes.categorySelect}
                    data={[
                        { label: 'All categories', value: 'all' },
                        ...categories.map((item) => ({
                            label: item.name,
                            value: String(item.id),
                        })),
                    ]}
                    onChange={(value) =>
                        filters.onCategoryChange(value ?? 'all')
                    }
                    value={category}
                />
                <Select
                    allowDeselect={false}
                    aria-label="Status"
                    className={classes.statusSelect}
                    data={[
                        { label: 'All statuses', value: 'all' },
                        ...subscriptionStatusFilterOptions,
                    ]}
                    onChange={(value) =>
                        filters.onStatusChange(
                            (value ?? 'all') as SubscriptionStatus | 'all',
                        )
                    }
                    value={status}
                />
                <div className={classes.sortGroup}>
                    <Select
                        allowDeselect={false}
                        aria-label="Sort by"
                        className={classes.sortSelect}
                        data={sortOptions}
                        leftSection={
                            <span className={classes.sortPrefix}>Sort</span>
                        }
                        leftSectionPointerEvents="none"
                        leftSectionWidth={42}
                        onChange={(value) => {
                            if (value !== null) {
                                filters.onSortFieldChange(value as SortField);
                            }
                        }}
                        value={sortField}
                    />
                    <Tooltip
                        label={
                            sortDirection === 'asc'
                                ? 'Sort ascending'
                                : 'Sort descending'
                        }
                        withArrow
                    >
                        <ActionIcon
                            aria-label="Toggle sort direction"
                            onClick={filters.onSortDirectionToggle}
                            size="input-sm"
                            variant="default"
                        >
                            {sortDirection === 'asc' ? (
                                <IconArrowNarrowUp size={18} />
                            ) : (
                                <IconArrowNarrowDown size={18} />
                            )}
                        </ActionIcon>
                    </Tooltip>
                </div>
                {filtersActive && (
                    <Button
                        className={classes.resetButton}
                        color="gray"
                        onClick={filters.onReset}
                        variant="subtle"
                    >
                        Reset
                    </Button>
                )}
            </div>
            <div className={classes.count}>
                <span>
                    {filteredCount === totalCount
                        ? feeds(totalCount)
                        : `${filteredCount.toLocaleString()} of ${feeds(totalCount)}`}
                </span>
                {isFetching && (
                    <span className={classes.updating} role="status">
                        <Loader size={12} />
                        Updating…
                    </span>
                )}
            </div>
        </section>
    );
}
