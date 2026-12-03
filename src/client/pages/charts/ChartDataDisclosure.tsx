import { Table } from '@mantine/core';
import { IconChevronRight } from '@tabler/icons-react';

import type { ChartData } from '../../api/charts';
import classes from '../ChartsPage.module.css';
import type { ChartReportView } from './ChartsDashboard';
import { formatDate } from './chartFormat';

type Day = ChartData['days'][number];

interface Column {
    readonly label: string;
    readonly value: (day: Day) => string;
}

function chartTableValue(value: number | null): string {
    return value === null ? '–' : value.toLocaleString();
}

const readingColumns: readonly Column[] = [
    { label: 'Received', value: (day) => day.received.toLocaleString() },
    { label: 'Read', value: (day) => chartTableValue(day.markedRead) },
    { label: 'Favorites', value: (day) => chartTableValue(day.saved) },
];

const refreshColumns: readonly Column[] = [
    {
        label: 'Successful',
        value: (day) => day.refreshSuccesses.toLocaleString(),
    },
    { label: 'Failed', value: (day) => day.refreshFailures.toLocaleString() },
    {
        label: 'Entries created',
        value: (day) => day.refreshEntriesCreated.toLocaleString(),
    },
];

const backlogColumns: readonly Column[] = [
    {
        label: 'Unread backlog',
        value: (day) => day.currentlyUnread.toLocaleString(),
    },
    {
        label: 'Read-through',
        value: (day) =>
            day.cohortReadThroughRate === null
                ? '–'
                : `${day.cohortReadThroughRate.toFixed(1)}%`,
    },
    { label: 'Received', value: (day) => day.received.toLocaleString() },
];

/** The numbers behind the charts of a report, one row per day. */
export function ChartDataDisclosure({
    data,
    view,
}: {
    readonly data: ChartData;
    readonly view: ChartReportView;
}) {
    const reading = view === 'overview' || view === 'reading';
    const columns = reading
        ? readingColumns
        : view === 'refresh'
          ? refreshColumns
          : backlogColumns;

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
                            {columns.map((column) => (
                                <Table.Th key={column.label} ta="right">
                                    {column.label}
                                </Table.Th>
                            ))}
                        </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                        {data.days.map((day) => (
                            <Table.Tr key={day.date}>
                                <Table.Td>{formatDate(day.date)}</Table.Td>
                                {columns.map((column) => (
                                    <Table.Td key={column.label} ta="right">
                                        {column.value(day)}
                                    </Table.Td>
                                ))}
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            </Table.ScrollContainer>
        </details>
    );
}
