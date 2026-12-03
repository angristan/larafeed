import '@mantine/charts/styles.css';

import { BarChart, Heatmap, LineChart } from '@mantine/charts';
import {
    Alert,
    Button,
    Loader,
    NavLink,
    SegmentedControl,
    Select,
    Skeleton,
    Stack,
    Table,
    Text,
    TextInput,
    VisuallyHidden,
} from '@mantine/core';
import {
    IconActivity,
    IconChartHistogram,
    IconChevronRight,
    IconListDetails,
    IconRefresh,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import {
    type FormEvent,
    type ReactNode,
    type PointerEvent as ReactPointerEvent,
    useEffect,
    useMemo,
    useState,
} from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';

import type { ChartData, ChartRequest } from '../api/charts';
import {
    canonicalChartSearch,
    defaultCustomDates,
    parseChartState,
} from '../chartState';
import {
    ApplicationContent,
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSidebarHeader,
    ApplicationSidebarNavigation,
    ApplicationSummary,
    type ApplicationSummaryItem,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { chartQueryOptions } from '../queries/charts';
import { subscriptionManagementQueryOptions } from '../queries/subscriptions';
import classes from './ChartsPage.module.css';

type ChartReportView = 'overview' | 'reading' | 'refresh' | 'backlog';

interface ChartSeries {
    readonly name: string;
    readonly label: string;
    readonly color: string;
}

// Each measure keeps one chart token on every chart and heatmap (DESIGN.md):
// received is neutral, read is slate, favorites are amber. Single-measure
// lines are ink, and refresh failures are rust.
const seriesColor = {
    received: 'var(--ds-chart-1)',
    read: 'var(--ds-chart-2)',
    saved: 'var(--ds-chart-3)',
    line: 'var(--ds-ink)',
    failure: 'var(--ds-rust)',
} as const;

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

const formatCount = (value: number) =>
    Number.isFinite(value) ? Number(value).toLocaleString() : '–';
const formatRate = (value: number) =>
    Number.isFinite(value) ? Number(value).toFixed(1) : '–';
const formatPercent = (value: number | null) => `${(value ?? 0).toFixed(1)}%`;

const formatDate = (date: string) =>
    new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'UTC',
    });

const formatShortDate = (date: string) =>
    new Date(`${date}T00:00:00.000Z`).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    });

function formatWindow({ startDate, endDate }: ChartData['window']): string {
    const year = (date: string) => date.slice(0, 4);
    const withYear = (date: string) =>
        `${formatShortDate(date)}, ${year(date)}`;
    return year(startDate) === year(endDate)
        ? `${formatShortDate(startDate)} – ${withYear(endDate)}`
        : `${withYear(startDate)} – ${withYear(endDate)}`;
}

function SeriesKey({ series }: { readonly series: readonly ChartSeries[] }) {
    return (
        <ul aria-label="Series" className={classes.seriesKey}>
            {series.map((item) => (
                <li key={item.name}>
                    <span
                        aria-hidden="true"
                        className={classes.swatch}
                        style={{ background: item.color }}
                    />
                    {item.label}
                </li>
            ))}
        </ul>
    );
}

function HeatmapKey({ color }: { readonly color: string }) {
    return (
        <div aria-hidden="true" className={classes.seriesKey}>
            <span>Less</span>
            {heatmapRamp(color).map((shade) => (
                <span
                    className={classes.swatch}
                    key={shade}
                    style={{ background: shade }}
                />
            ))}
            <span>More</span>
        </div>
    );
}

function ChartSection({
    children,
    detail,
    footer,
    keySeries,
    title,
}: {
    readonly children: ReactNode;
    readonly detail?: string;
    readonly footer?: ReactNode;
    readonly keySeries?: ReactNode;
    readonly title: string;
}) {
    const trackTooltip = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.pointerType !== 'mouse') return;
        const region = event.currentTarget;
        const tooltip = region.querySelector<HTMLElement>(
            '.recharts-tooltip-wrapper',
        );
        if (tooltip === null) return;
        const regionBounds = region.getBoundingClientRect();
        const pointerY = event.clientY - regionBounds.top;
        const tooltipHeight = Math.max(tooltip.offsetHeight, 140);
        const below = pointerY + tooltipHeight + 20;
        const top =
            below > regionBounds.height
                ? pointerY - tooltipHeight - 12
                : pointerY + 12;
        region.style.setProperty('--chart-tooltip-y', `${Math.max(8, top)}px`);
    };

    return (
        <ApplicationWorkSurface>
            <ApplicationSectionHeader
                actions={keySeries}
                description={detail}
                title={title}
            />
            <div className={classes.chartBody} onPointerMove={trackTooltip}>
                {children}
            </div>
            {footer}
        </ApplicationWorkSurface>
    );
}

function chartTableValue(value: number | null): string {
    return value === null ? '–' : value.toLocaleString();
}

function ChartDataDisclosure({
    data,
    view,
}: {
    readonly data: ChartData;
    readonly view: ChartReportView;
}) {
    const reading = view === 'overview' || view === 'reading';
    const refresh = view === 'refresh';

    return (
        <details className={classes.dataDisclosure}>
            <summary>
                <IconChevronRight
                    aria-hidden="true"
                    className={classes.disclosureIcon}
                    size={14}
                    stroke={1.5}
                />
                View daily chart data
            </summary>
            <Table.ScrollContainer minWidth={reading ? 560 : 500}>
                <Table className={classes.dataTable} withRowBorders>
                    <Table.Thead>
                        <Table.Tr>
                            <Table.Th>Date</Table.Th>
                            {reading && (
                                <>
                                    <Table.Th ta="right">Received</Table.Th>
                                    <Table.Th ta="right">Read</Table.Th>
                                    <Table.Th ta="right">Favorites</Table.Th>
                                </>
                            )}
                            {refresh && (
                                <>
                                    <Table.Th ta="right">Successful</Table.Th>
                                    <Table.Th ta="right">Failed</Table.Th>
                                    <Table.Th ta="right">
                                        Entries created
                                    </Table.Th>
                                </>
                            )}
                            {!reading && !refresh && (
                                <>
                                    <Table.Th ta="right">
                                        Unread backlog
                                    </Table.Th>
                                    <Table.Th ta="right">Read-through</Table.Th>
                                    <Table.Th ta="right">Received</Table.Th>
                                </>
                            )}
                        </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                        {data.days.map((day) => (
                            <Table.Tr key={day.date}>
                                <Table.Td>{formatDate(day.date)}</Table.Td>
                                {reading && (
                                    <>
                                        <Table.Td ta="right">
                                            {day.received.toLocaleString()}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {chartTableValue(day.markedRead)}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {chartTableValue(day.saved)}
                                        </Table.Td>
                                    </>
                                )}
                                {refresh && (
                                    <>
                                        <Table.Td ta="right">
                                            {day.refreshSuccesses.toLocaleString()}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {day.refreshFailures.toLocaleString()}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {day.refreshEntriesCreated.toLocaleString()}
                                        </Table.Td>
                                    </>
                                )}
                                {!reading && !refresh && (
                                    <>
                                        <Table.Td ta="right">
                                            {day.currentlyUnread.toLocaleString()}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {day.cohortReadThroughRate === null
                                                ? '–'
                                                : `${day.cohortReadThroughRate.toFixed(1)}%`}
                                        </Table.Td>
                                        <Table.Td ta="right">
                                            {day.received.toLocaleString()}
                                        </Table.Td>
                                    </>
                                )}
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            </Table.ScrollContainer>
        </details>
    );
}

function heatmapData(
    days: ChartData['days'],
    key: keyof ChartData['days'][number],
): Record<string, number> {
    const result: Record<string, number> = {};
    for (const day of days) {
        const value = day[key];
        if (typeof value === 'number') result[day.date] = value;
    }
    return result;
}

function heatmapRamp(color: string): string[] {
    return [30, 55, 80, 100].map((share) =>
        share === 100
            ? color
            : `color-mix(in srgb, ${color} ${share}%, var(--ds-paper))`,
    );
}

function DensityHeatmap({
    color,
    data,
    days,
    label,
    window,
}: {
    readonly color: string;
    readonly data: Record<string, number>;
    readonly days: number;
    readonly label: (value: number) => string;
    readonly window: ChartData['window'];
}) {
    // Short windows get larger cells so a month does not shrink to a stamp.
    const rectSize = days <= 120 ? 16 : 9;
    return (
        <Heatmap
            colors={heatmapRamp(color)}
            data={data}
            endDate={window.endDate}
            gap={days <= 120 ? 3 : 2}
            getTooltipLabel={({ date, value }) =>
                `${formatDate(date)} – ${label(value ?? 0)}`
            }
            rectRadius={2}
            rectSize={rectSize}
            startDate={window.startDate}
            withMonthLabels
            withTooltip
            withWeekdayLabels
        />
    );
}

function ReadingFlowChart({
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

function ChartsDashboard({
    data,
    view,
}: {
    readonly data: ChartData;
    readonly view: ChartReportView;
}) {
    const refreshActivity = data.days.map((day) => ({
        date: formatShortDate(day.date),
        successes: day.refreshSuccesses,
        failures: day.refreshFailures,
        totalAttempts: day.refreshSuccesses + day.refreshFailures,
        entriesCreated: day.refreshEntriesCreated,
    }));
    const refreshRates = data.days.map((day) => {
        const attempts = day.refreshSuccesses + day.refreshFailures;
        return {
            date: formatShortDate(day.date),
            successRate:
                attempts === 0 ? null : (day.refreshSuccesses / attempts) * 100,
        };
    });
    const backlog = data.days.map((day) => ({
        date: formatShortDate(day.date),
        backlog: day.currentlyUnread,
    }));
    const readThrough = data.days.map((day) => ({
        date: formatShortDate(day.date),
        rate: day.cohortReadThroughRate,
    }));
    const { summary } = data;
    const summaries: Record<
        ChartReportView,
        { label: string; items: ApplicationSummaryItem[] }
    > = {
        overview: {
            label: 'Overview',
            items: [
                {
                    label: 'entries received',
                    value: summary.received.toLocaleString(),
                },
                {
                    label: 'read-through',
                    value: formatPercent(summary.cohortReadThroughRate),
                },
                {
                    label: 'unread backlog',
                    value: summary.currentUnread.toLocaleString(),
                },
                {
                    label: 'refresh success',
                    value: formatPercent(summary.refreshSuccessRate),
                },
            ],
        },
        reading: {
            label: 'Reading activity',
            items: [
                {
                    label: 'received',
                    value: summary.received.toLocaleString(),
                },
                {
                    label: 'read',
                    value: summary.currentlyRead.toLocaleString(),
                },
                {
                    label: 'favorites',
                    value: summary.currentlySaved.toLocaleString(),
                },
                {
                    label: 'read-through',
                    value: formatPercent(summary.cohortReadThroughRate),
                },
            ],
        },
        refresh: {
            label: 'Refresh health',
            items: [
                {
                    label: 'attempts',
                    value: summary.refreshAttempts.toLocaleString(),
                },
                {
                    label: 'success rate',
                    value: formatPercent(summary.refreshSuccessRate),
                },
                {
                    label: 'failures',
                    value: summary.refreshFailures.toLocaleString(),
                    tone: summary.refreshFailures > 0 ? 'failure' : undefined,
                },
                {
                    label: 'entries created',
                    value: summary.refreshEntriesCreated.toLocaleString(),
                },
            ],
        },
        backlog: {
            label: 'Backlog pressure',
            items: [
                {
                    label: 'unread backlog',
                    value: summary.currentUnread.toLocaleString(),
                },
                {
                    label: 'read-through',
                    value: formatPercent(summary.cohortReadThroughRate),
                },
                {
                    label: 'received',
                    value: summary.received.toLocaleString(),
                },
                {
                    label: 'read',
                    value: summary.currentlyRead.toLocaleString(),
                },
            ],
        },
    };
    const current = summaries[view];
    const dayCount = data.days.length;

    const backlogChart = (title: string, detail: string, h: number) => (
        <ChartSection detail={detail} title={title}>
            <LineChart
                {...lineProps}
                data={backlog}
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
    const successRateChart = (title: string) => (
        <ChartSection detail="Successful attempts by day" title={title}>
            <LineChart
                {...lineProps}
                connectNulls={false}
                data={refreshRates}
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

    return (
        <>
            <ApplicationSummary
                items={current.items}
                label={`${current.label} summary`}
            />

            {view === 'overview' && (
                <>
                    <ReadingFlowChart data={data} />
                    <div className={classes.reportGrid}>
                        {backlogChart(
                            'Unread backlog',
                            'Unread pressure over time',
                            220,
                        )}
                        {successRateChart('Refresh success rate')}
                    </div>
                </>
            )}

            {view === 'reading' && (
                <>
                    <ReadingFlowChart data={data} withCoverage />
                    <div className={classes.reportGrid}>
                        <ChartSection
                            detail="Reads per calendar day"
                            keySeries={<HeatmapKey color={seriesColor.read} />}
                            title="Reading density"
                        >
                            <DensityHeatmap
                                color={seriesColor.read}
                                data={heatmapData(data.days, 'markedRead')}
                                days={dayCount}
                                label={(value) =>
                                    value === 0
                                        ? 'No reads'
                                        : `${value} read${value > 1 ? 's' : ''}`
                                }
                                window={data.window}
                            />
                        </ChartSection>
                        <ChartSection
                            detail="Entries added to favorites per calendar day"
                            keySeries={<HeatmapKey color={seriesColor.saved} />}
                            title="Favorites density"
                        >
                            <DensityHeatmap
                                color={seriesColor.saved}
                                data={heatmapData(data.days, 'saved')}
                                days={dayCount}
                                label={(value) =>
                                    value === 0
                                        ? 'No favorites'
                                        : `${value} favorite${value > 1 ? 's' : ''}`
                                }
                                window={data.window}
                            />
                        </ChartSection>
                    </div>
                </>
            )}

            {view === 'refresh' &&
                (summary.refreshAttempts > 0 ? (
                    <>
                        <ChartSection
                            detail="Successful and failed refreshes"
                            keySeries={
                                <SeriesKey series={refreshAttemptSeries} />
                            }
                            title="Refresh attempts"
                        >
                            <LineChart
                                {...lineProps}
                                data={refreshActivity}
                                dataKey="date"
                                h={280}
                                series={[...refreshAttemptSeries]}
                                valueFormatter={formatCount}
                            />
                        </ChartSection>
                        <div className={classes.reportGrid}>
                            {successRateChart('Success rate')}
                            <ChartSection
                                detail="New entries found during refreshes"
                                title="Entries created"
                            >
                                <LineChart
                                    {...lineProps}
                                    data={refreshActivity}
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
                        </div>
                    </>
                ) : (
                    <ApplicationWorkSurface>
                        <Text c="dimmed" size="sm">
                            No refresh activity recorded for this period.
                        </Text>
                    </ApplicationWorkSurface>
                ))}

            {view === 'backlog' && (
                <>
                    {backlogChart(
                        'Unread backlog',
                        'Unread pressure over time',
                        280,
                    )}
                    <div className={classes.reportGrid}>
                        <ChartSection
                            detail="Cohort completion by day"
                            title="Read-through rate"
                        >
                            <LineChart
                                {...lineProps}
                                connectNulls={false}
                                data={readThrough}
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
                        <ChartSection
                            detail="New entries per calendar day"
                            keySeries={
                                <HeatmapKey color={seriesColor.received} />
                            }
                            title="Arrival density"
                        >
                            <DensityHeatmap
                                color={seriesColor.received}
                                data={heatmapData(data.days, 'received')}
                                days={dayCount}
                                label={(value) =>
                                    value === 0
                                        ? 'No entries'
                                        : `${value} entr${value > 1 ? 'ies' : 'y'}`
                                }
                                window={data.window}
                            />
                        </ChartSection>
                    </div>
                </>
            )}

            <ApplicationWorkSurface>
                <ChartDataDisclosure data={data} view={view} />
            </ApplicationWorkSurface>
        </>
    );
}

const rangeOptions = [
    { value: '30', short: '30d', long: '30 days' },
    { value: '90', short: '90d', long: '90 days' },
    { value: '365', short: '1y', long: '1 year' },
] as const;

function ChartReportWorkspace({ view }: { readonly view: ChartReportView }) {
    const [searchParameters] = useSearchParams();
    const location = useLocation();
    const navigate = useNavigate();
    const state = useMemo(
        () => parseChartState(searchParameters),
        [searchParameters],
    );
    const subscriptions = useQuery(subscriptionManagementQueryOptions);
    const charts = useQuery(chartQueryOptions(state));
    const [startDate, setStartDate] = useState(state.startDate ?? '');
    const [endDate, setEndDate] = useState(state.endDate ?? '');

    useEffect(() => {
        setStartDate(state.startDate ?? '');
        setEndDate(state.endDate ?? '');
    }, [state.endDate, state.startDate]);

    const update = (next: ChartRequest) => {
        const search = canonicalChartSearch(next);
        void navigate({
            pathname: location.pathname,
            search: search.length > 0 ? `?${search}` : '',
        });
    };
    const applyDates = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        update({ ...state, range: 'custom', startDate, endDate });
    };
    const reportRoutes = [
        {
            view: 'overview',
            to: '/charts',
            label: 'Overview',
            icon: IconListDetails,
        },
        {
            view: 'reading',
            to: '/charts/reading',
            label: 'Reading activity',
            icon: IconActivity,
        },
        {
            view: 'refresh',
            to: '/charts/refresh',
            label: 'Refresh health',
            icon: IconRefresh,
        },
        {
            view: 'backlog',
            to: '/charts/backlog',
            label: 'Backlog trends',
            icon: IconChartHistogram,
        },
    ] as const;
    const sidebar = (
        <>
            <ApplicationSidebarHeader title="Charts" />
            <ApplicationSidebarNavigation>
                {reportRoutes.map((report) => {
                    const Icon = report.icon;
                    return (
                        <NavLink
                            key={report.to}
                            active={view === report.view}
                            component={Link}
                            label={report.label}
                            leftSection={<Icon size={16} stroke={1.5} />}
                            to={`${report.to}${location.search}`}
                        />
                    );
                })}
            </ApplicationSidebarNavigation>
        </>
    );

    const title = {
        overview: 'Charts overview',
        reading: 'Reading activity',
        refresh: 'Refresh health',
        backlog: 'Backlog trends',
    }[view];
    const scopeValue =
        state.feedId !== null
            ? `feed:${state.feedId}`
            : state.categoryId !== null
              ? `category:${state.categoryId}`
              : 'all';
    const scopeOptions = [
        { value: 'all', label: 'All subscriptions' },
        ...(subscriptions.data?.subscriptions.map((subscription) => ({
            value: `feed:${subscription.feedId}`,
            label: `Feed · ${
                subscription.customFeedName ?? subscription.feedName
            }`,
        })) ?? []),
        ...(subscriptions.data?.categories.map((category) => ({
            value: `category:${category.id}`,
            label: `Category · ${category.name}`,
        })) ?? []),
    ];
    const updateScope = (value: string | null) => {
        if (value === null || value === 'all') {
            update({ ...state, feedId: null, categoryId: null });
            return;
        }
        const [kind, rawId] = value.split(':');
        const id = Number(rawId);
        if (!Number.isSafeInteger(id)) return;
        update({
            ...state,
            feedId: kind === 'feed' ? id : null,
            categoryId: kind === 'category' ? id : null,
        });
    };

    const scopeControl = (
        <Select
            aria-label="Chart scope"
            className={classes.scopeSelect}
            data={scopeOptions}
            disabled={subscriptions.isError}
            nothingFoundMessage="No matching feeds or categories"
            onChange={updateScope}
            rightSection={
                subscriptions.isPending ? <Loader size="xs" /> : undefined
            }
            searchable
            size="sm"
            value={scopeValue}
        />
    );

    const rangeControl = (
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
                    update({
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

    return (
        <ApplicationPage activePage="charts" sidebar={sidebar}>
            <ApplicationContent
                actions={
                    <div className={classes.headerControls}>
                        {scopeControl}
                        {rangeControl}
                    </div>
                }
                gap="lg"
                title={title}
            >
                {(state.range === 'custom' || charts.data !== undefined) && (
                    <div className={classes.toolbar}>
                        {state.range === 'custom' && (
                            <form
                                className={classes.dateForm}
                                onSubmit={applyDates}
                            >
                                <TextInput
                                    aria-label="Start"
                                    max={endDate}
                                    onChange={(event) =>
                                        setStartDate(event.currentTarget.value)
                                    }
                                    size="xs"
                                    type="date"
                                    value={startDate}
                                />
                                <span aria-hidden="true">–</span>
                                <TextInput
                                    aria-label="End"
                                    max={defaultCustomDates(Date.now()).endDate}
                                    min={startDate}
                                    onChange={(event) =>
                                        setEndDate(event.currentTarget.value)
                                    }
                                    size="xs"
                                    type="date"
                                    value={endDate}
                                />
                                <Button
                                    size="xs"
                                    type="submit"
                                    variant="default"
                                >
                                    Apply
                                </Button>
                            </form>
                        )}
                        {charts.data !== undefined && (
                            <Text className={classes.window}>
                                {formatWindow(charts.data.window)}
                            </Text>
                        )}
                    </div>
                )}

                {subscriptions.isError && (
                    <Alert color="red" title="Chart scopes unavailable">
                        <Stack align="flex-start" gap="xs">
                            <Text size="sm">{subscriptions.error.message}</Text>
                            <Button
                                onClick={() => void subscriptions.refetch()}
                                size="xs"
                                variant="default"
                            >
                                Retry
                            </Button>
                        </Stack>
                    </Alert>
                )}

                {charts.isPending && (
                    <Stack aria-label="Loading charts" gap="lg" role="status">
                        <Skeleton height={30} width="60%" />
                        <Skeleton height={280} />
                    </Stack>
                )}
                {charts.isError && (
                    <Alert color="red" role="alert" title="Charts unavailable">
                        <Stack align="flex-start" gap="sm">
                            <Text size="sm">{charts.error.message}</Text>
                            <Button
                                leftSection={
                                    <IconRefresh aria-hidden="true" size={16} />
                                }
                                onClick={() => void charts.refetch()}
                                size="xs"
                                variant="default"
                            >
                                Retry
                            </Button>
                        </Stack>
                    </Alert>
                )}
                {charts.data !== undefined && (
                    <ChartsDashboard data={charts.data} view={view} />
                )}
            </ApplicationContent>
        </ApplicationPage>
    );
}

export function ChartsPage() {
    return <ChartReportWorkspace view="overview" />;
}

export function ReadingChartsPage() {
    return <ChartReportWorkspace view="reading" />;
}

export function RefreshChartsPage() {
    return <ChartReportWorkspace view="refresh" />;
}

export function BacklogChartsPage() {
    return <ChartReportWorkspace view="backlog" />;
}
