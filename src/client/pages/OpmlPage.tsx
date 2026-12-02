import {
    Alert,
    Badge,
    Button,
    FileInput,
    Group,
    Loader,
    Progress,
    Stack,
    Text,
    Title,
} from '@mantine/core';
import {
    IconCheck,
    IconDownload,
    IconFileImport,
    IconRefresh,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useMemo, useState } from 'react';
import type { OpmlImport } from '../api/opml';
import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import {
    createOpmlImportMutationOptions,
    isActiveOpmlImport,
    opmlImportListQueryOptions,
} from '../queries/opml';
import classes from './OpmlPage.module.css';

const MAX_OPML_BYTES = 2_000_000;
const MAX_OPML_CHARACTERS = 2_000_000;
const MAX_FILENAME_CHARACTERS = 255;
const MAX_VISIBLE_ERRORS = 5;
const ACCEPTED_OPML_EXTENSIONS = /\.(?:opml|xml)$/i;

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});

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

function validateFile(file: File): string | null {
    const filename = file.name.trim();

    if (filename.length === 0 || !ACCEPTED_OPML_EXTENSIONS.test(filename)) {
        return 'Choose a file with an .opml or .xml extension.';
    }

    if (filename.length > MAX_FILENAME_CHARACTERS) {
        return `Use a filename with ${MAX_FILENAME_CHARACTERS.toLocaleString()} characters or fewer.`;
    }

    if (file.size > MAX_OPML_BYTES) {
        return 'Choose an OPML file smaller than 2 MB.';
    }

    return null;
}

function formatTimestamp(timestamp: number): string {
    return dateTimeFormatter.format(new Date(timestamp));
}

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
                        Started {formatTimestamp(opmlImport.createdAt)}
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

export function OpmlPage() {
    const queryClient = useQueryClient();
    const importsQuery = useQuery(opmlImportListQueryOptions);
    const uploadMutation = useMutation(
        createOpmlImportMutationOptions(queryClient),
    );
    const [file, setFile] = useState<File | null>(null);
    const [fileError, setFileError] = useState<string | null>(null);
    const [readingFile, setReadingFile] = useState(false);

    const sortedImports = useMemo(
        () =>
            [...(importsQuery.data?.imports ?? [])].sort(
                (left, right) => right.createdAt - left.createdAt,
            ),
        [importsQuery.data?.imports],
    );

    const handleFileChange = (nextFile: File | null) => {
        setFile(nextFile);
        setFileError(nextFile === null ? null : validateFile(nextFile));
        uploadMutation.reset();
    };

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();

        if (file === null) {
            setFileError('Choose an OPML file to import.');
            return;
        }

        const metadataError = validateFile(file);
        if (metadataError !== null) {
            setFileError(metadataError);
            return;
        }

        setReadingFile(true);
        setFileError(null);

        try {
            const opml = await file.text();
            if (opml.length === 0) {
                setFileError('The selected file is empty.');
                return;
            }
            if (opml.length > MAX_OPML_CHARACTERS) {
                setFileError(
                    `The selected file contains more than ${MAX_OPML_CHARACTERS.toLocaleString()} characters.`,
                );
                return;
            }

            uploadMutation.mutate(
                { opml, filename: file.name.trim() },
                {
                    onSuccess: () => {
                        setFile(null);
                        setFileError(null);
                    },
                },
            );
        } catch {
            setFileError('Larafeed could not read the selected file.');
        } finally {
            setReadingFile(false);
        }
    };

    const uploadPending = readingFile || uploadMutation.isPending;

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="Import & export"
            settingsNavigation
        >
            <ApplicationSettingsContent
                description="Move subscription lists into or out of Larafeed with OPML files."
                title="Import & export"
            >
                <ApplicationWorkSurface>
                    <section aria-labelledby="opml-upload-heading">
                        <ApplicationSectionHeader
                            description="Adds the feeds in the file, with their category paths."
                            title={
                                <span id="opml-upload-heading">
                                    Import OPML
                                </span>
                            }
                        />
                        <form onSubmit={handleSubmit}>
                            <Stack gap="md">
                                <FileInput
                                    accept=".opml,.xml,application/xml,text/xml"
                                    clearable
                                    description={`An .opml or .xml file, smaller than 2 MB and at most ${MAX_OPML_CHARACTERS.toLocaleString()} characters.`}
                                    disabled={uploadPending}
                                    error={fileError ?? undefined}
                                    label="Upload OPML file"
                                    leftSection={
                                        <IconFileImport
                                            aria-hidden="true"
                                            size={18}
                                        />
                                    }
                                    onChange={handleFileChange}
                                    placeholder="Select or drop an .opml file"
                                    value={file}
                                />
                                {uploadMutation.isError && (
                                    <Alert
                                        color="red"
                                        role="alert"
                                        title="Import could not be started"
                                    >
                                        {uploadMutation.error.message}
                                    </Alert>
                                )}
                                <Group gap="sm" mt="xs">
                                    <Button
                                        disabled={
                                            file === null || fileError !== null
                                        }
                                        loading={uploadPending}
                                        type="submit"
                                        variant="filled"
                                    >
                                        Import subscriptions
                                    </Button>
                                    {uploadMutation.isSuccess && (
                                        <Group c="dimmed" gap={6} role="status">
                                            <IconCheck
                                                aria-hidden="true"
                                                size={16}
                                            />
                                            <Text inherit size="sm">
                                                Import started. Larafeed is
                                                processing import #
                                                {uploadMutation.data.id}.
                                            </Text>
                                        </Group>
                                    )}
                                </Group>
                            </Stack>
                        </form>
                    </section>
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <section aria-labelledby="history-heading" id="history">
                        <ApplicationSectionHeader
                            actions={
                                importsQuery.isFetching &&
                                !importsQuery.isPending ? (
                                    <Group
                                        aria-live="polite"
                                        gap="xs"
                                        role="status"
                                    >
                                        <Loader size="xs" />
                                        <Text c="dimmed" size="xs">
                                            Updating…
                                        </Text>
                                    </Group>
                                ) : undefined
                            }
                            title={
                                <span id="history-heading">
                                    Import progress
                                </span>
                            }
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
                            <Alert
                                color="red"
                                title="Import progress is unavailable"
                                role="alert"
                            >
                                <Stack align="flex-start" gap="sm">
                                    <Text size="sm">
                                        {importsQuery.error.message}
                                    </Text>
                                    <Button
                                        leftSection={
                                            <IconRefresh
                                                aria-hidden="true"
                                                size={16}
                                            />
                                        }
                                        onClick={() =>
                                            void importsQuery.refetch()
                                        }
                                        size="xs"
                                        variant="default"
                                    >
                                        Retry
                                    </Button>
                                </Stack>
                            </Alert>
                        )}

                        {importsQuery.data !== undefined && (
                            <ImportHistory imports={sortedImports} />
                        )}
                    </section>
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <section aria-labelledby="opml-export-heading">
                        <ApplicationSectionHeader
                            description="Download your subscriptions and categories as an OPML file."
                            title={
                                <span id="opml-export-heading">
                                    Export OPML
                                </span>
                            }
                        />
                        <Button
                            component="a"
                            download="feeds.opml"
                            href="/api/opml/export"
                            leftSection={
                                <IconDownload aria-hidden="true" size={16} />
                            }
                            variant="default"
                        >
                            Download OPML
                        </Button>
                    </section>
                </ApplicationWorkSurface>
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
