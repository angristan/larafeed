import {
    Alert,
    Box,
    Button,
    Center,
    Flex,
    Group,
    ScrollArea,
    Skeleton,
    Stack,
    Text,
    Title,
    Typography,
} from '@mantine/core';
import {
    IconArrowLeft,
    IconBook,
    IconExternalLink,
    IconFileText,
    IconRefresh,
} from '@tabler/icons-react';
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import type { ReaderEntry, ReaderEntryPage } from '../../api/reader';
import { formatRelativeTime } from '../../formatTime';
import { useArticleTextSettings } from '../../readerPreferences';
import { prepareArticleHtml } from './articleHtml';
import {
    ArticleHtml,
    EntrySummary,
    FullArticle,
    FullArticleSummary,
    PaneSkeleton,
    SummarySkeleton,
} from './EntryContentPanes';
import { EntryToolbar } from './EntryToolbar';
import classes from './Reader.module.css';
import { estimateReadingTime, readingTimeLabel } from './readingTime';

interface ReaderEntryDetailProps {
    readonly entry: ReaderEntry | undefined;
    /**
     * The same entry as returned by the list query, which already holds the
     * title, feed, and flags. The pane paints its header from this while the
     * detail request is in flight, so a click never shows an empty frame.
     */
    readonly previewEntry: ReaderEntryPage['entries'][number] | undefined;
    readonly selected: boolean;
    readonly isPending: boolean;
    readonly isFetching: boolean;
    readonly error: Error | null;
    readonly readPending: boolean;
    readonly starPending: boolean;
    readonly archivePending: boolean;
    readonly summarize: boolean;
    readonly onRetry: () => void;
    readonly onBack: () => void;
    readonly onSetSummarize: (summarize: boolean) => void;
    readonly onSetRead: (read: boolean) => void;
    readonly onSetStarred: (starred: boolean) => void;
    readonly onSetArchived: (archived: boolean) => void;
}

const SINGLE_PANE_MEDIA_QUERY = '(max-width: 68.74em)';

function NoEntrySelected() {
    return (
        <section aria-label="Entry detail" className={classes.detailPane}>
            <Center className={classes.emptyDetail}>
                <Stack align="center" gap="xs" ta="center">
                    <IconBook aria-hidden="true" size={28} stroke={1.4} />
                    <Text fw={650} size="sm">
                        Select an entry to read
                    </Text>
                    <Text c="dimmed" maw={300} size="xs">
                        Choose an article from the reading queue. You can use J
                        and K to move through entries.
                    </Text>
                </Stack>
            </Center>
        </section>
    );
}

function EntryLoading() {
    return (
        <section
            aria-busy="true"
            aria-label="Loading entry"
            className={classes.detailPane}
        >
            <Stack gap="md" p="lg">
                <Skeleton height={30} width="70%" />
                <Skeleton height={16} width="35%" />
                <Skeleton height={12} mt="lg" />
                <Skeleton height={12} />
                <Skeleton height={12} width="92%" />
                <Skeleton height={180} mt="md" />
            </Stack>
        </section>
    );
}

function RetryButton({ onRetry }: { readonly onRetry: () => void }) {
    return (
        <Button
            leftSection={<IconRefresh aria-hidden="true" size={15} />}
            onClick={onRetry}
            size="xs"
            variant="light"
        >
            Retry
        </Button>
    );
}

function EntryError({
    error,
    onBack,
    onRetry,
}: {
    readonly error: Error;
    readonly onBack: () => void;
    readonly onRetry: () => void;
}) {
    return (
        <section aria-label="Entry error" className={classes.detailPane}>
            <Alert color="red" m="lg" title="Entry unavailable">
                <Stack gap="sm">
                    <Text size="sm">{error.message}</Text>
                    <Group>
                        <Button
                            className={classes.mobileOnly}
                            leftSection={
                                <IconArrowLeft aria-hidden="true" size={15} />
                            }
                            onClick={onBack}
                            size="xs"
                            variant="default"
                        >
                            Back to entries
                        </Button>
                        <RetryButton onRetry={onRetry} />
                    </Group>
                </Stack>
            </Alert>
        </section>
    );
}

function NoFeedText({
    url,
    onFetchFullArticle,
}: {
    readonly url: string | null;
    readonly onFetchFullArticle: () => void;
}) {
    return (
        <Alert color="gray" title="The feed has no text for this entry">
            {url === null ? null : (
                <Stack align="flex-start" gap="sm">
                    <Text size="sm">
                        Fetch the full article here, or read it on the
                        publisher’s site.
                    </Text>
                    <Group gap="xs">
                        <Button
                            leftSection={<IconFileText size={15} stroke={2} />}
                            onClick={onFetchFullArticle}
                            size="xs"
                            variant="light"
                        >
                            Fetch the full article
                        </Button>
                        <Button
                            component="a"
                            href={url}
                            rel="noopener noreferrer"
                            rightSection={
                                <IconExternalLink
                                    aria-hidden="true"
                                    size={14}
                                />
                            }
                            size="xs"
                            target="_blank"
                            variant="default"
                        >
                            Open original
                        </Button>
                    </Group>
                </Stack>
            )}
        </Alert>
    );
}

export const ReaderEntryDetail = memo(function ReaderEntryDetail({
    entry,
    previewEntry,
    selected,
    isPending,
    isFetching,
    error,
    readPending,
    starPending,
    archivePending,
    summarize,
    onRetry,
    onBack,
    onSetSummarize,
    onSetRead,
    onSetStarred,
    onSetArchived,
}: ReaderEntryDetailProps) {
    const shownEntry = entry ?? previewEntry;
    const detailHeading = useRef<HTMLHeadingElement>(null);
    const focusedEntry = useRef<number | null>(null);
    const viewport = useRef<HTMLDivElement>(null);
    // One parse per article gives both the rendered HTML and the reading
    // time. Marking the entry read replaces the entry object but keeps
    // contentHtml, so this does not run again.
    const article = useMemo(
        () =>
            entry?.contentHtml == null
                ? null
                : prepareArticleHtml(entry.contentHtml),
        [entry?.contentHtml],
    );
    const readingTime = useMemo(
        () => (article === null ? null : estimateReadingTime(article.text)),
        [article],
    );
    const scrollToTop = useCallback(
        () => viewport.current?.scrollTo({ top: 0, behavior: 'instant' }),
        [],
    );

    const [fullArticle, setFullArticle] = useState(false);
    const [articleText] = useArticleTextSettings();
    const toggleFullArticle = useCallback(
        () => setFullArticle((value) => !value),
        [],
    );

    const entryId = shownEntry?.id;
    useEffect(() => {
        if (entryId === undefined) return;
        setFullArticle(false);
        scrollToTop();
    }, [entryId, scrollToTop]);

    // In the single-pane layout, opening an entry moves focus to its title.
    useEffect(() => {
        if (!selected) {
            focusedEntry.current = null;
            return;
        }
        if (
            shownEntry === undefined ||
            focusedEntry.current === shownEntry.id ||
            typeof window === 'undefined' ||
            !window.matchMedia(SINGLE_PANE_MEDIA_QUERY).matches
        ) {
            return;
        }

        const heading = detailHeading.current;
        if (heading !== null) {
            focusedEntry.current = shownEntry.id;
            heading.focus();
        }
    }, [shownEntry, selected]);

    if (!selected) return <NoEntrySelected />;
    if (isPending && shownEntry === undefined) return <EntryLoading />;
    if (error !== null && shownEntry === undefined) {
        return <EntryError error={error} onBack={onBack} onRetry={onRetry} />;
    }
    if (shownEntry === undefined) return null;

    const showFullArticle = fullArticle && entry?.url != null;

    return (
        <Flex
            aria-busy={isFetching}
            className={classes.detailPane}
            direction="column"
            w="100%"
        >
            <EntryToolbar
                archivePending={archivePending}
                entry={shownEntry}
                fullArticle={fullArticle}
                onBack={onBack}
                onSetArchived={onSetArchived}
                onSetRead={onSetRead}
                onSetStarred={onSetStarred}
                onSetSummarize={onSetSummarize}
                onToggleFullArticle={toggleFullArticle}
                readPending={readPending}
                starPending={starPending}
                summarize={summarize}
            />

            <ScrollArea
                className={classes.detailScroll}
                classNames={{
                    scrollbar: classes.readerScrollbar,
                    thumb: classes.readerScrollbarThumb,
                }}
                viewportRef={viewport}
            >
                <Box className={classes.articleScrollContent} pl={20} pr={20}>
                    <Typography
                        className={classes.articleTypography}
                        data-size={articleText.size}
                        data-typeface={articleText.typeface}
                        data-width={articleText.width}
                    >
                        <Title
                            ref={detailHeading}
                            className={classes.entryTitle}
                            tabIndex={-1}
                        >
                            {shownEntry.title || 'Untitled entry'}
                        </Title>
                        <Text c="dimmed" size="sm">
                            {shownEntry.author ? `${shownEntry.author} • ` : ''}
                            {formatRelativeTime(shownEntry.publishedAt)}
                            {readingTime !== null && (
                                <span title="Estimated reading time at 300 words per minute">
                                    {` • ${readingTimeLabel(readingTime)}`}
                                </span>
                            )}
                        </Text>

                        {entry === undefined && error !== null && (
                            <Alert
                                color="red"
                                role="alert"
                                title="Entry unavailable"
                            >
                                <Stack gap="sm">
                                    <Text size="sm">{error.message}</Text>
                                    <RetryButton onRetry={onRetry} />
                                </Stack>
                            </Alert>
                        )}

                        <div hidden={summarize}>
                            {entry === undefined ? (
                                // The header is already painted from the list
                                // row; only the article waits for its payload.
                                error === null ? (
                                    <PaneSkeleton label="Loading entry" />
                                ) : null
                            ) : showFullArticle ? (
                                <FullArticle entryId={entry.id} />
                            ) : entry.contentHtml === null ||
                              entry.contentHtml.trim().length === 0 ? (
                                <NoFeedText
                                    onFetchFullArticle={() =>
                                        setFullArticle(true)
                                    }
                                    url={entry.url}
                                />
                            ) : (
                                <ArticleHtml html={article?.html ?? ''} />
                            )}
                        </div>
                        <section aria-label="AI summary" hidden={!summarize}>
                            <Flex align="center" gap="xs" mb="sm">
                                <Text c="dimmed" fw={600} size="sm">
                                    AI summary
                                </Text>
                                {summarize && (
                                    <Button
                                        className={classes.summaryReturn}
                                        leftSection={
                                            <IconArrowLeft
                                                aria-hidden="true"
                                                size={14}
                                            />
                                        }
                                        onClick={() => onSetSummarize(false)}
                                        size="xs"
                                        variant="subtle"
                                    >
                                        Back to article
                                    </Button>
                                )}
                            </Flex>
                            {summarize &&
                                (entry === undefined ? (
                                    <SummarySkeleton />
                                ) : showFullArticle ? (
                                    <FullArticleSummary entryId={entry.id} />
                                ) : (
                                    <EntrySummary entryId={entry.id} />
                                ))}
                        </section>
                    </Typography>
                </Box>
            </ScrollArea>
        </Flex>
    );
});
