import { BarChart, Heatmap, LineChart } from '@mantine/charts';
import { Text } from '@mantine/core';

import type { ChartData } from '../../api/charts';
import classes from '../ChartsPage.module.css';
import {
    ChartSection,
    type ChartSeries,
    HeatmapKey,
    heatmapRamp,
    SeriesKey,
    seriesColor,
} from './ChartSection';
import {
    formatCount,
    formatDate,
    formatRate,
    formatShortDate,
} from './chartFormat';

type Days = ChartData['days'];

const readingFlowSeries: readonly ChartSeries[] = [
    { name: 'received', label: 'Received', color: seriesColor.received },
    { name: 'read', label: 'Read', color: seriesColor.read },
    { name: 'saved', label: 'Favorites', color: seriesColor.saved },
];

export const refreshAttemptSeries: readonly ChartSeries[] = [
    {
        name: 'totalAttempts',
        label: 'Total attempts',
        color: seriesColor.received,
    },
    { name: 'successes', label: 'Successful', color: seriesColor.read },
    { name: 'failures', label: 'Failed', color: seriesColor.failure },
];

// Hairline grid, no axis titles; the section heading names the measure.
// Tick text color comes from ChartsPage.module.css. Date ticks that would collide are dropped so charts fit a phone screen.
const chartFrameProps = {
    gridColor: 'var(--ds-line)',
    strokeDasharray: '0',
    tickLine: 'none',
    withLegend: false,
    xAxisProps: { minTickGap: 24 },
} as const;

const lineProps = {
    ...chartFrameProps,
    curveType: 'linear',
    dotProps: { r: 0 },
    activeDotProps: { r: 3.5, strokeWidth: 0 },
    strokeWidth: 1.5,
} as const;

const percentAxis = { domain: [0, 100] };

export function ReadingFlowChart({
    data,
    withCoverage = false,
}: {
    readonly data: ChartData;
    readonly withCoverage?: boolean;
}) {
    const readingFlow = data.days.map((day) => ({
        date: formatShortDate(day.date),
        received: day.received,
        read: day.markedRead ?? 0,
        saved: day.saved ?? 0,
    }));
    const coverage =
        data.activityCoverageStart === null
            ? 'Reader activity tracking starts after this chart window.'
            : `Reader activity tracking is complete from ${data.activityCoverageStart}. Earlier days are shown as unavailable.`;
    return (
        <ChartSection
            detail="Received, read, and added to favorites"
            footer={
                withCoverage ? (
                    <Text className={classes.note}>{coverage}</Text>
                ) : undefined
            }
            keySeries={<SeriesKey series={readingFlowSeries} />}
            title="Reading flow"
        >
            <BarChart
                {...chartFrameProps}
                data={readingFlow}
                dataKey="date"
                h={280}
                maxBarWidth={14}
                series={[...readingFlowSeries]}
                valueFormatter={formatCount}
            />
        </ChartSection>
    );
}

export function BacklogChart({
    days,
    h,
}: {
    readonly days: Days;
    readonly h: number;
}) {
    return (
        <ChartSection detail="Unread pressure over time" title="Unread backlog">
            <LineChart
                {...lineProps}
                data={days.map((day) => ({
                    date: formatShortDate(day.date),
                    backlog: day.currentlyUnread,
                }))}
                dataKey="date"
                h={h}
                series={[
                    {
                        name: 'backlog',
                        label: 'Unread backlog',
                        color: seriesColor.line,
                    },
                ]}
                valueFormatter={formatCount}
            />
        </ChartSection>
    );
}

export function SuccessRateChart({
    days,
    title,
}: {
    readonly days: Days;
    readonly title: string;
}) {
    return (
        <ChartSection detail="Successful attempts by day" title={title}>
            <LineChart
                {...lineProps}
                connectNulls={false}
                data={days.map((day) => {
                    const attempts = day.refreshSuccesses + day.refreshFailures;
                    return {
                        date: formatShortDate(day.date),
                        successRate:
                            attempts === 0
                                ? null
                                : (day.refreshSuccesses / attempts) * 100,
                    };
                })}
                dataKey="date"
                h={220}
                series={[
                    {
                        name: 'successRate',
                        label: 'Success rate',
                        color: seriesColor.line,
                    },
                ]}
                unit="%"
                valueFormatter={formatRate}
                yAxisProps={percentAxis}
            />
        </ChartSection>
    );
}

function refreshActivity(days: Days) {
    return days.map((day) => ({
        date: formatShortDate(day.date),
        successes: day.refreshSuccesses,
        failures: day.refreshFailures,
        totalAttempts: day.refreshSuccesses + day.refreshFailures,
        entriesCreated: day.refreshEntriesCreated,
    }));
}

export function RefreshAttemptsChart({ days }: { readonly days: Days }) {
    return (
        <ChartSection
            detail="Successful and failed refreshes"
            keySeries={<SeriesKey series={refreshAttemptSeries} />}
            title="Refresh attempts"
        >
            <LineChart
                {...lineProps}
                data={refreshActivity(days)}
                dataKey="date"
                h={280}
                series={[...refreshAttemptSeries]}
                valueFormatter={formatCount}
            />
        </ChartSection>
    );
}

export function EntriesCreatedChart({ days }: { readonly days: Days }) {
    return (
        <ChartSection
            detail="New entries found during refreshes"
            title="Entries created"
        >
            <LineChart
                {...lineProps}
                data={refreshActivity(days)}
                dataKey="date"
                h={220}
                series={[
                    {
                        name: 'entriesCreated',
                        label: 'Entries created',
                        color: seriesColor.line,
                    },
                ]}
                valueFormatter={formatCount}
            />
        </ChartSection>
    );
}

export function ReadThroughChart({ days }: { readonly days: Days }) {
    return (
        <ChartSection
            detail="Cohort completion by day"
            title="Read-through rate"
        >
            <LineChart
                {...lineProps}
                connectNulls={false}
                data={days.map((day) => ({
                    date: formatShortDate(day.date),
                    rate: day.cohortReadThroughRate,
                }))}
                dataKey="date"
                h={220}
                series={[
                    {
                        name: 'rate',
                        label: 'Read-through',
                        color: seriesColor.line,
                    },
                ]}
                unit="%"
                valueFormatter={formatRate}
                yAxisProps={percentAxis}
            />
        </ChartSection>
    );
}

type DailyCount = 'markedRead' | 'saved' | 'received';

/** A calendar of one daily count, shaded in one chart color. */
export function DensityChart({
    color,
    data,
    detail,
    label,
    measure,
    title,
}: {
    readonly color: string;
    readonly data: ChartData;
    readonly detail: string;
    // "3 reads"; also called with 0 for days without any.
    readonly label: (value: number) => string;
    readonly measure: DailyCount;
    readonly title: string;
}) {
    const counts: Record<string, number> = {};
    for (const day of data.days) {
        const value = day[measure];
        if (typeof value === 'number') counts[day.date] = value;
    }
    // Short windows get larger cells so a month does not shrink to a stamp.
    const short = data.days.length <= 120;
    return (
        <ChartSection
            detail={detail}
            keySeries={<HeatmapKey color={color} />}
            title={title}
        >
            <Heatmap
                colors={heatmapRamp(color)}
                data={counts}
                endDate={data.window.endDate}
                gap={short ? 3 : 2}
                getTooltipLabel={({ date, value }) =>
                    `${formatDate(date)} – ${label(value ?? 0)}`
                }
                rectRadius={2}
                rectSize={short ? 16 : 9}
                startDate={data.window.startDate}
                withMonthLabels
                withTooltip
                withWeekdayLabels
            />
        </ChartSection>
    );
}
