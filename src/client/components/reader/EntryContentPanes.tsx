import {
    Alert,
    Box,
    Button,
    Skeleton,
    Space,
    Stack,
    Text,
} from '@mantine/core';
import {
    useMutation,
    useMutationState,
    useQuery,
    useQueryClient,
} from '@tanstack/react-query';
import { type ReactNode, useEffect, useMemo } from 'react';

import {
    entryFullContentQueryOptions,
    fetchEntryFullContentMutationOptions,
    fullContentKeys,
    summarizeEntryFullContentMutationOptions,
} from '../../queries/fullContent';
import {
    entrySummaryQueryOptions,
    generateEntrySummaryMutationOptions,
} from '../../queries/summaries';
import { externalizeArticleLinks } from './articleHtml';
import classes from './Reader.module.css';

export function PaneSkeleton({ label }: { readonly label: string }) {
    return (
        <div
            aria-label={label}
            className={classes.articleContent}
            role="status"
        >
            <Skeleton height={8} radius="xl" width="95%" />
            <Skeleton height={8} mt={6} radius="xl" width="100%" />
            <Skeleton height={8} mt={6} radius="xl" width="89%" />
            <Skeleton height={8} mt={6} radius="xl" width="92%" />
            <Box mt={16} />
            <Skeleton height={8} radius="xl" width="97%" />
            <Skeleton height={8} mt={6} radius="xl" width="85%" />
            <Skeleton height={8} mb={20} mt={6} radius="xl" width="91%" />
        </div>
    );
}

export function SummarySkeleton() {
    return <PaneSkeleton label="Loading summary" />;
}

/**
 * Renders article or summary HTML. The Worker sanitizes it before storage;
 * links are rewritten to open in a new tab.
 */
export function ArticleHtml({ html }: { readonly html: string }) {
    return (
        <div
            className={classes.articleContent}
            dangerouslySetInnerHTML={{ __html: html }}
        />
    );
}

function SummaryHtml({ html }: { readonly html: string }) {
    const externalized = useMemo(() => externalizeArticleLinks(html), [html]);
    return (
        <>
            <ArticleHtml html={externalized} />
            <Space mt={20} />
        </>
    );
}

function PaneError({
    title,
    message,
    onRetry,
    children,
}: {
    readonly title: string;
    readonly message: string;
    readonly onRetry: () => void;
    readonly children?: ReactNode;
}) {
    return (
        <Alert color="red" title={title}>
            <Stack gap="sm">
                <Text size="sm">{message}</Text>
                {children}
                <Button onClick={onRetry} size="xs" variant="light">
                    Retry
                </Button>
            </Stack>
        </Alert>
    );
}

/** The full article, fetched from the publisher the first time it opens. */
export function FullArticle({ entryId }: { readonly entryId: number }) {
    const queryClient = useQueryClient();
    const contentQuery = useQuery(entryFullContentQueryOptions(entryId));
    const fetchMutation = useMutation(
        fetchEntryFullContentMutationOptions(queryClient, entryId),
    );
    const fullContent = contentQuery.data?.fullContent ?? null;
    const fetchContent = fetchMutation.mutate;
    const fullHtml = useMemo(
        () =>
            fullContent === null
                ? null
                : externalizeArticleLinks(fullContent.html),
        [fullContent],
    );

    useEffect(() => {
        if (
            contentQuery.isSuccess &&
            fullContent === null &&
            fetchMutation.isIdle
        ) {
            fetchContent();
        }
    }, [
        fetchContent,
        fetchMutation.isIdle,
        fullContent,
        contentQuery.isSuccess,
    ]);

    if (contentQuery.error !== null) {
        return (
            <PaneError
                message={contentQuery.error.message}
                onRetry={() => void contentQuery.refetch()}
                title="Full article unavailable"
            />
        );
    }

    if (fetchMutation.error !== null) {
        return (
            <PaneError
                message={fetchMutation.error.message}
                onRetry={() => fetchMutation.mutate()}
                title="Full article unavailable"
            >
                <Text c="dimmed" size="sm">
                    You can still open the original article on the publisher’s
                    website.
                </Text>
            </PaneError>
        );
    }

    if (fullHtml === null || fetchMutation.isPending) {
        return <PaneSkeleton label="Loading full article" />;
    }

    return <ArticleHtml html={fullHtml} />;
}

/** An AI summary of the full article. */
export function FullArticleSummary({ entryId }: { readonly entryId: number }) {
    const queryClient = useQueryClient();
    const contentQuery = useQuery(entryFullContentQueryOptions(entryId));
    const summarizeMutation = useMutation(
        summarizeEntryFullContentMutationOptions(queryClient, entryId),
    );
    // The article pane owns fetching; observe its mutation to surface errors.
    const fetchStates = useMutationState({
        filters: { mutationKey: fullContentKeys.fetch(entryId) },
        select: (mutation) => ({
            status: mutation.state.status,
            error: mutation.state.error,
        }),
    });
    const latestFetch = fetchStates[fetchStates.length - 1];
    const fullContent = contentQuery.data?.fullContent ?? null;
    const summary = fullContent?.summary ?? null;
    const generate = summarizeMutation.mutate;

    useEffect(() => {
        if (
            fullContent !== null &&
            summary === null &&
            summarizeMutation.isIdle
        ) {
            generate();
        }
    }, [fullContent, generate, summary, summarizeMutation.isIdle]);

    if (contentQuery.error !== null) {
        return (
            <PaneError
                message={contentQuery.error.message}
                onRetry={() => void contentQuery.refetch()}
                title="Summary unavailable"
            />
        );
    }

    if (fullContent === null && latestFetch?.status === 'error') {
        return (
            <Alert color="red" title="Full article unavailable">
                <Text size="sm">
                    {latestFetch.error?.message ??
                        'Could not fetch the full article.'}{' '}
                    Switch to the article view to retry.
                </Text>
            </Alert>
        );
    }

    if (summarizeMutation.error !== null) {
        return (
            <PaneError
                message={summarizeMutation.error.message}
                onRetry={() => summarizeMutation.mutate()}
                title="Summary unavailable"
            />
        );
    }

    if (summary === null || summarizeMutation.isPending) {
        return <SummarySkeleton />;
    }

    return <SummaryHtml html={summary.html} />;
}

/** An AI summary of the entry's feed content. */
export function EntrySummary({ entryId }: { readonly entryId: number }) {
    const queryClient = useQueryClient();
    const summaryQuery = useQuery(entrySummaryQueryOptions(entryId));
    const generateMutation = useMutation(
        generateEntrySummaryMutationOptions(queryClient, entryId),
    );
    const summary = summaryQuery.data?.summary ?? null;
    const generate = generateMutation.mutate;

    useEffect(() => {
        if (
            summaryQuery.isSuccess &&
            summary === null &&
            generateMutation.isIdle
        ) {
            generate();
        }
    }, [generate, generateMutation.isIdle, summary, summaryQuery.isSuccess]);

    if (summaryQuery.error !== null) {
        return (
            <PaneError
                message={summaryQuery.error.message}
                onRetry={() => void summaryQuery.refetch()}
                title="Summary unavailable"
            />
        );
    }

    if (generateMutation.error !== null) {
        return (
            <PaneError
                message={generateMutation.error.message}
                onRetry={() => generateMutation.mutate()}
                title="Summary unavailable"
            />
        );
    }

    if (summary === null || generateMutation.isPending) {
        return <SummarySkeleton />;
    }

    return <SummaryHtml html={summary.html} />;
}
