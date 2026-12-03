import {
    Button,
    Loader,
    SegmentedControl,
    Select,
    TextInput,
    VisuallyHidden,
} from '@mantine/core';
import { type FormEvent, useEffect, useState } from 'react';

import type { ChartRequest } from '../../api/charts';
import type { SubscriptionManagement } from '../../api/subscriptions';
import { defaultCustomDates } from '../../chartState';
import classes from '../ChartsPage.module.css';

type UpdateChart = (next: ChartRequest) => void;

/** Picks all subscriptions, one feed or one category. */
export function ChartScopeSelect({
    state,
    management,
    isPending,
    isError,
    onChange,
}: {
    readonly state: ChartRequest;
    readonly management: SubscriptionManagement | undefined;
    readonly isPending: boolean;
    readonly isError: boolean;
    readonly onChange: UpdateChart;
}) {
    const value =
        state.feedId !== null
            ? `feed:${state.feedId}`
            : state.categoryId !== null
              ? `category:${state.categoryId}`
              : 'all';
    const options = [
        { value: 'all', label: 'All subscriptions' },
        ...(management?.subscriptions.map((subscription) => ({
            value: `feed:${subscription.feedId}`,
            label: `Feed · ${
                subscription.customFeedName ?? subscription.feedName
            }`,
        })) ?? []),
        ...(management?.categories.map((category) => ({
            value: `category:${category.id}`,
            label: `Category · ${category.name}`,
        })) ?? []),
    ];
    const select = (next: string | null) => {
        if (next === null || next === 'all') {
            onChange({ ...state, feedId: null, categoryId: null });
            return;
        }
        const [kind, rawId] = next.split(':');
        const id = Number(rawId);
        if (!Number.isSafeInteger(id)) return;
        onChange({
            ...state,
            feedId: kind === 'feed' ? id : null,
            categoryId: kind === 'category' ? id : null,
        });
    };

    return (
        <Select
            aria-label="Chart scope"
            className={classes.scopeSelect}
            data={options}
            disabled={isError}
            nothingFoundMessage="No matching feeds or categories"
            onChange={select}
            rightSection={isPending ? <Loader size="xs" /> : undefined}
            searchable
            size="sm"
            value={value}
        />
    );
}

const rangeOptions = [
    { value: '30', short: '30d', long: '30 days' },
    { value: '90', short: '90d', long: '90 days' },
    { value: '365', short: '1y', long: '1 year' },
] as const;

export function ChartRangeControl({
    state,
    onChange,
}: {
    readonly state: ChartRequest;
    readonly onChange: UpdateChart;
}) {
    return (
        <fieldset aria-label="Chart date range" className={classes.rangeGroup}>
            <SegmentedControl
                aria-label="Date range"
                data={[
                    ...rangeOptions.map((option) => ({
                        value: option.value,
                        label: (
                            <span>
                                <span aria-hidden="true">{option.short}</span>
                                <VisuallyHidden>{option.long}</VisuallyHidden>
                            </span>
                        ),
                    })),
                    { value: 'custom', label: 'Custom' },
                ]}
                onChange={(value) => {
                    const range = value as ChartRequest['range'];
                    const custom = defaultCustomDates(Date.now());
                    onChange({
                        ...state,
                        range,
                        startDate: range === 'custom' ? custom.startDate : null,
                        endDate: range === 'custom' ? custom.endDate : null,
                    });
                }}
                size="sm"
                value={state.range}
            />
        </fieldset>
    );
}

/** Start and end inputs for the custom range, applied together. */
export function CustomDateForm({
    state,
    onChange,
}: {
    readonly state: ChartRequest;
    readonly onChange: UpdateChart;
}) {
    const [startDate, setStartDate] = useState(state.startDate ?? '');
    const [endDate, setEndDate] = useState(state.endDate ?? '');

    useEffect(() => {
        setStartDate(state.startDate ?? '');
        setEndDate(state.endDate ?? '');
    }, [state.endDate, state.startDate]);

    const apply = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        onChange({ ...state, range: 'custom', startDate, endDate });
    };

    return (
        <form className={classes.dateForm} onSubmit={apply}>
            <TextInput
                aria-label="Start"
                max={endDate}
                onChange={(event) => setStartDate(event.currentTarget.value)}
                size="xs"
                type="date"
                value={startDate}
            />
            <span aria-hidden="true">–</span>
            <TextInput
                aria-label="End"
                max={defaultCustomDates(Date.now()).endDate}
                min={startDate}
                onChange={(event) => setEndDate(event.currentTarget.value)}
                size="xs"
                type="date"
                value={endDate}
            />
            <Button size="xs" type="submit" variant="default">
                Apply
            </Button>
        </form>
    );
}
