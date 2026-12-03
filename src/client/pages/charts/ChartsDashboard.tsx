import { Text } from '@mantine/core';

import type { ChartData } from '../../api/charts';
import {
    ApplicationSummary,
    type ApplicationSummaryItem,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import classes from '../ChartsPage.module.css';
import { ChartDataDisclosure } from './ChartDataDisclosure';
import { seriesColor } from './ChartSection';
import { formatPercent } from './chartFormat';
import {
    BacklogChart,
    DensityChart,
    EntriesCreatedChart,
    ReadingFlowChart,
    ReadThroughChart,
    RefreshAttemptsChart,
    SuccessRateChart,
} from './charts';

export type ChartReportView = 'overview' | 'reading' | 'refresh' | 'backlog';

function reportSummary(
    view: ChartReportView,
    summary: ChartData['summary'],
): { label: string; items: ApplicationSummaryItem[] } {
    const received = {
        label: 'received',
        value: summary.received.toLocaleString(),
    };
    const read = {
        label: 'read',
        value: summary.currentlyRead.toLocaleString(),
    };
    const readThrough = {
        label: 'read-through',
        value: formatPercent(summary.cohortReadThroughRate),
    };
    const unreadBacklog = {
        label: 'unread backlog',
        value: summary.currentUnread.toLocaleString(),
    };
    switch (view) {
        case 'overview':
            return {
                label: 'Overview',
                items: [
                    {
                        label: 'entries received',
                        value: summary.received.toLocaleString(),
                    },
                    readThrough,
                    unreadBacklog,
                    {
                        label: 'refresh success',
                        value: formatPercent(summary.refreshSuccessRate),
                    },
                ],
            };
        case 'reading':
            return {
                label: 'Reading activity',
                items: [
                    received,
                    read,
                    {
                        label: 'favorites',
                        value: summary.currentlySaved.toLocaleString(),
                    },
                    readThrough,
                ],
            };
        case 'refresh':
            return {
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
                        tone:
                            summary.refreshFailures > 0 ? 'failure' : undefined,
                    },
                    {
                        label: 'entries created',
                        value: summary.refreshEntriesCreated.toLocaleString(),
                    },
                ],
            };
        case 'backlog':
            return {
                label: 'Backlog pressure',
                items: [unreadBacklog, readThrough, received, read],
            };
    }
}

function RefreshReport({ data }: { readonly data: ChartData }) {
    if (data.summary.refreshAttempts === 0) {
        return (
            <ApplicationWorkSurface>
                <Text c="dimmed" size="sm">
                    No refresh activity recorded for this period.
                </Text>
            </ApplicationWorkSurface>
        );
    }
    return (
        <>
            <RefreshAttemptsChart days={data.days} />
            <div className={classes.reportGrid}>
                <SuccessRateChart days={data.days} title="Success rate" />
                <EntriesCreatedChart days={data.days} />
            </div>
        </>
    );
}

/** The summary strip, the charts of one report and its daily data. */
export function ChartsDashboard({
    data,
    view,
}: {
    readonly data: ChartData;
    readonly view: ChartReportView;
}) {
    const summary = reportSummary(view, data.summary);

    return (
        <>
            <ApplicationSummary
                items={summary.items}
                label={`${summary.label} summary`}
            />

            {view === 'overview' && (
                <>
                    <ReadingFlowChart data={data} />
                    <div className={classes.reportGrid}>
                        <BacklogChart days={data.days} h={220} />
                        <SuccessRateChart
                            days={data.days}
                            title="Refresh success rate"
                        />
                    </div>
                </>
            )}

            {view === 'reading' && (
                <>
                    <ReadingFlowChart data={data} withCoverage />
                    <div className={classes.reportGrid}>
                        <DensityChart
                            color={seriesColor.read}
                            data={data}
                            detail="Reads per calendar day"
                            label={(value) =>
                                value === 0
                                    ? 'No reads'
                                    : `${value} read${value > 1 ? 's' : ''}`
                            }
                            measure="markedRead"
                            title="Reading density"
                        />
                        <DensityChart
                            color={seriesColor.saved}
                            data={data}
                            detail="Entries added to favorites per calendar day"
                            label={(value) =>
                                value === 0
                                    ? 'No favorites'
                                    : `${value} favorite${value > 1 ? 's' : ''}`
                            }
                            measure="saved"
                            title="Favorites density"
                        />
                    </div>
                </>
            )}

            {view === 'refresh' && <RefreshReport data={data} />}

            {view === 'backlog' && (
                <>
                    <BacklogChart days={data.days} h={280} />
                    <div className={classes.reportGrid}>
                        <ReadThroughChart days={data.days} />
                        <DensityChart
                            color={seriesColor.received}
                            data={data}
                            detail="New entries per calendar day"
                            label={(value) =>
                                value === 0
                                    ? 'No entries'
                                    : `${value} entr${value > 1 ? 'ies' : 'y'}`
                            }
                            measure="received"
                            title="Arrival density"
                        />
                    </div>
                </>
            )}

            <ApplicationWorkSurface>
                <ChartDataDisclosure data={data} view={view} />
            </ApplicationWorkSurface>
        </>
    );
}
