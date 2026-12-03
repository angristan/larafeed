import {
    Alert,
    Anchor,
    Button,
    Center,
    Skeleton,
    Stack,
    Text,
} from '@mantine/core';
import { IconPlus, IconRefresh } from '@tabler/icons-react';
import { Link } from 'react-router';

import type { ReaderState } from '../../readerState';
import classes from './Reader.module.css';

const emptyStates = {
    all: {
        title: 'No entries yet',
        message: 'New entries will appear after the next feed refresh.',
    },
    unread: {
        title: 'You’re all caught up',
        message: 'New unread entries will appear here.',
    },
    read: {
        title: 'No read entries',
        message: 'Entries you open will appear here.',
    },
    favorites: {
        title: 'No favorites yet',
        message: 'Add an entry to favorites to keep it here.',
    },
} as const;

const skeletonRows = ['first', 'second', 'third', 'fourth', 'fifth'];

export function EntryListSkeleton() {
    return (
        <Stack
            aria-label="Loading entries"
            className={classes.entryScrollState}
            gap={0}
        >
            {skeletonRows.map((key) => (
                <div className={classes.entrySkeleton} key={key}>
                    <Skeleton height={18} radius="sm" width="82%" />
                    <Skeleton height={12} mt={14} radius="sm" width="58%" />
                </div>
            ))}
        </Stack>
    );
}

export function EntryListError({
    error,
    onRetry,
}: {
    readonly error: Error;
    readonly onRetry: () => void;
}) {
    return (
        <Center className={classes.entryScrollState} pb="xl" px="xl">
            <Alert color="red" title="Entries unavailable">
                <Stack gap="sm">
                    <Text size="sm">{error.message}</Text>
                    <Button
                        leftSection={
                            <IconRefresh aria-hidden="true" size={15} />
                        }
                        onClick={onRetry}
                        size="xs"
                        variant="light"
                    >
                        Retry
                    </Button>
                </Stack>
            </Alert>
        </Center>
    );
}

function AddFirstFeed({ onAddFeed }: { readonly onAddFeed: () => void }) {
    return (
        <Stack align="center" gap="sm" ta="center">
            <Stack align="center" gap={4}>
                <Text fw={650} size="sm">
                    Add your first feed
                </Text>
                <Text c="dimmed" maw={280} size="xs">
                    Paste a website or feed URL to start reading.
                </Text>
            </Stack>
            <Button
                leftSection={<IconPlus aria-hidden="true" size={15} />}
                onClick={onAddFeed}
                size="xs"
            >
                Add feed
            </Button>
            <Text c="dimmed" maw={280} size="xs">
                Coming from another reader?{' '}
                <Anchor component={Link} inherit to="/settings/opml">
                    Import an OPML file
                </Anchor>
            </Text>
        </Stack>
    );
}

export function EmptyEntryList({
    filter,
    onAddFirstFeed,
}: {
    readonly filter: ReaderState['filter'];
    // Set only when the user has no subscriptions yet.
    readonly onAddFirstFeed?: () => void;
}) {
    const emptyState = emptyStates[filter];

    return (
        <Center
            className={`${classes.emptyEntries} ${classes.entryScrollState}`}
        >
            {onAddFirstFeed === undefined ? (
                <Stack align="center" gap={4} ta="center">
                    <Text fw={650} size="sm">
                        {emptyState.title}
                    </Text>
                    <Text c="dimmed" maw={260} size="xs">
                        {emptyState.message}
                    </Text>
                </Stack>
            ) : (
                <AddFirstFeed onAddFeed={onAddFirstFeed} />
            )}
        </Center>
    );
}
