import '@mantine/charts/styles.css';

import { Alert, Button, NavLink, Skeleton, Stack, Text } from '@mantine/core';
import {
    IconActivity,
    IconChartHistogram,
    IconListDetails,
    IconRefresh,
} from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router';

import type { ChartRequest } from '../api/charts';
import { canonicalChartSearch, parseChartState } from '../chartState';
import {
    ApplicationContent,
    ApplicationPage,
    ApplicationSidebarHeader,
    ApplicationSidebarNavigation,
} from '../components/ApplicationPage';
import { chartQueryOptions } from '../queries/charts';
import { subscriptionManagementQueryOptions } from '../queries/subscriptions';
import classes from './ChartsPage.module.css';
import {
    ChartRangeControl,
    ChartScopeSelect,
    CustomDateForm,
} from './charts/ChartFilters';
import {
    type ChartReportView,
    ChartsDashboard,
} from './charts/ChartsDashboard';
import { formatWindow } from './charts/chartFormat';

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

const reportTitles = {
    overview: 'Charts overview',
    reading: 'Reading activity',
    refresh: 'Refresh health',
    backlog: 'Backlog trends',
} as const satisfies Record<ChartReportView, string>;

/** Report links keep the current range and scope. */
function ChartsSidebar({
    view,
    search,
}: {
    readonly view: ChartReportView;
    readonly search: string;
}) {
    return (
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
                            to={`${report.to}${search}`}
                        />
                    );
                })}
            </ApplicationSidebarNavigation>
        </>
    );
}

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

    const update = (next: ChartRequest) => {
        const search = canonicalChartSearch(next);
        void navigate({
            pathname: location.pathname,
            search: search.length > 0 ? `?${search}` : '',
        });
    };

    return (
        <ApplicationPage
            activePage="charts"
            sidebar={<ChartsSidebar search={location.search} view={view} />}
        >
            <ApplicationContent
                actions={
                    <div className={classes.headerControls}>
                        <ChartScopeSelect
                            isError={subscriptions.isError}
                            isPending={subscriptions.isPending}
                            management={subscriptions.data}
                            onChange={update}
                            state={state}
                        />
                        <ChartRangeControl onChange={update} state={state} />
                    </div>
                }
                gap="lg"
                title={reportTitles[view]}
            >
                {(state.range === 'custom' || charts.data !== undefined) && (
                    <div className={classes.toolbar}>
                        {state.range === 'custom' && (
                            <CustomDateForm onChange={update} state={state} />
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
