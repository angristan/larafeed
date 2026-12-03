import { Badge, Group, Loader, Progress, Text, Title } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import type { OpmlImport } from '../../api/opml';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { RetryAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../formatTime';
import {
    isActiveOpmlImport,
    opmlImportListQueryOptions,
} from '../../queries/opml';
import classes from '../OpmlPage.module.css';

const MAX_VISIBLE_ERRORS = 5;

const statePresentation = {
    pending: { label: 'Pending', color: 'gray' },
    processing: { label: 'Processing', color: 'gray' },
    completed: { label: 'Completed', color: 'gray' },
    failed: { label: 'Failed', color: 'red' },
    canceled: { label: 'Canceled', color: 'gray' },
} as const satisfies Record<
    OpmlImport['state'],
    { readonly label: string; readonly color: string }
>;

function progressValue(opmlImport: OpmlImport): number {
    if (opmlImport.totalItems === 0) {
        return opmlImport.state === 'completed' ? 100 : 0;
    }

    const processed =
        opmlImport.succeededItems +
        opmlImport.failedItems +
        opmlImport.skippedItems;
    return Math.min(100, (processed / opmlImport.totalItems) * 100);
}

function ImportRow({ opmlImport }: { readonly opmlImport: OpmlImport }) {
    const presentation = statePresentation[opmlImport.state];
    const active = isActiveOpmlImport(opmlImport);
    const processed =
        opmlImport.succeededItems +
        opmlImport.failedItems +
        opmlImport.skippedItems;
    const visibleErrors = opmlImport.errors.slice(0, MAX_VISIBLE_ERRORS);
    const hiddenErrorCount = Math.max(
        0,
        opmlImport.errors.length - visibleErrors.length,
    );
    const headingId = `opml-import-${opmlImport.id}`;

    return (
        <article aria-labelledby={headingId} className={classes.row}>
            <div className={classes.rowHeader}>
                <div className={classes.rowTitle}>
                    <Title id={headingId} order={3}>
                        {opmlImport.filename ?? `Import #${opmlImport.id}`}
                    </Title>
                    <Text c="dimmed" size="xs">
                        Started {formatDateTime(opmlImport.createdAt)}
                    </Text>
                </div>
                <Badge color={presentation.color} size="sm">
                    {presentation.label}
                </Badge>
            </div>

            {active && (
                <Progress
                    aria-label={`${processed.toLocaleString()} of ${opmlImport.totalItems.toLocaleString()} feeds processed`}
                    color="gray"
                    size="sm"
                    value={progressValue(opmlImport)}
                />
            )}

            <Text
                aria-live={active ? 'polite' : undefined}
                className={classes.facts}
                size="sm"
            >
                {opmlImport.totalItems === 0 && active ? (
                    'Waiting for feeds to be discovered…'
                ) : (
                    <>
                        {active
                            ? `${processed.toLocaleString()} of ${opmlImport.totalItems.toLocaleString()} processed`
                            : `${opmlImport.totalItems.toLocaleString()} feeds`}
                        {' · '}
                        {opmlImport.succeededItems.toLocaleString()} added
                        {' · '}
                        {opmlImport.skippedItems.toLocaleString()} skipped
                        {' · '}
                        <span
                            data-failure={
                                opmlImport.failedItems > 0 || undefined
                            }
                        >
                            {opmlImport.failedItems.toLocaleString()} failed
                        </span>
                    </>
                )}
            </Text>

            {visibleErrors.length > 0 && (
                <ul className={classes.errors}>
                    {visibleErrors.map((error) => (
                        <li key={`${error.position}-${error.feedUrl}`}>
                            <Text size="sm">
                                {error.title ?? error.feedUrl}
                            </Text>
                            <Text
                                c="dimmed"
                                lineClamp={1}
                                size="xs"
                                title={error.feedUrl}
                            >
                                {error.feedUrl} · {error.errorClass}
                            </Text>
                        </li>
                    ))}
                    {hiddenErrorCount > 0 && (
                        <li>
                            <Text c="dimmed" size="xs">
                                {hiddenErrorCount.toLocaleString()} more errors
                                are not shown.
                            </Text>
                        </li>
                    )}
                </ul>
            )}
        </article>
    );
}

function ImportHistory({
    imports,
}: {
    readonly imports: readonly OpmlImport[];
}) {
    if (imports.length === 0) {
        return (
            <Text c="dimmed" size="sm">
                No imports yet. Import an OPML file to add its feeds and
                categories.
            </Text>
        );
    }

    return (
        <div>
            {imports.map((opmlImport) => (
                <ImportRow key={opmlImport.id} opmlImport={opmlImport} />
            ))}
        </div>
    );
}

/** Every OPML import, newest first, with live progress for running ones. */
export function ImportProgressSection() {
    const importsQuery = useQuery(opmlImportListQueryOptions);
    const sortedImports = useMemo(
        () =>
            [...(importsQuery.data?.imports ?? [])].sort(
                (left, right) => right.createdAt - left.createdAt,
            ),
        [importsQuery.data?.imports],
    );

    return (
        <section aria-labelledby="history-heading" id="history">
            <ApplicationSectionHeader
                actions={
                    importsQuery.isFetching && !importsQuery.isPending ? (
                        <Group aria-live="polite" gap="xs" role="status">
                            <Loader size="xs" />
                            <Text c="dimmed" size="xs">
                                Updating…
                            </Text>
                        </Group>
                    ) : undefined
                }
                title={<span id="history-heading">Import progress</span>}
            />

            {importsQuery.isPending && (
                <Group aria-live="polite" gap="xs" role="status">
                    <Loader size="xs" />
                    <Text c="dimmed" size="sm">
                        Loading OPML imports…
                    </Text>
                </Group>
            )}

            {importsQuery.isError && (
                <RetryAlert
                    error={importsQuery.error}
                    onRetry={() => void importsQuery.refetch()}
                    title="Import progress is unavailable"
                />
            )}

            {importsQuery.data !== undefined && (
                <ImportHistory imports={sortedImports} />
            )}
        </section>
    );
}
