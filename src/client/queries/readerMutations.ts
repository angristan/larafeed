import {
    mutationOptions,
    type QueryClient,
    useMutation,
    useQueryClient,
} from '@tanstack/react-query';
import { Effect } from 'effect';

import { requireCsrfToken } from '../api/auth';
import {
    markCategoryReadThrough,
    markFeedReadThrough,
    ReaderClientError,
    setEntryArchived,
    setEntryRead,
    setEntryStarred,
} from '../api/reader';
import {
    entryKeys,
    invalidateReaderAfterInteraction,
    invalidateReaderAfterReadThrough,
    reconcileReaderInteraction,
    subscriptionKeys,
} from './reader';

export function entryReadMutationOptions(
    queryClient: QueryClient,
    entryId: number,
) {
    return mutationOptions({
        mutationKey: entryKeys.interaction(entryId, 'read'),
        scope: { id: `reader-entry-${entryId}` },
        retry: false,
        mutationFn: (read: boolean) =>
            Effect.runPromise(
                setEntryRead({
                    entryId,
                    read,
                    csrfToken: requireCsrfToken(ReaderClientError),
                }),
            ),
        onSuccess: async (interaction) => {
            reconcileReaderInteraction(queryClient, interaction);
            await invalidateReaderAfterInteraction(queryClient);
        },
    });
}

export function entryStarMutationOptions(
    queryClient: QueryClient,
    entryId: number,
) {
    return mutationOptions({
        mutationKey: entryKeys.interaction(entryId, 'star'),
        scope: { id: `reader-entry-${entryId}` },
        retry: false,
        mutationFn: (starred: boolean) =>
            Effect.runPromise(
                setEntryStarred({
                    entryId,
                    starred,
                    csrfToken: requireCsrfToken(ReaderClientError),
                }),
            ),
        onSuccess: async (interaction) => {
            reconcileReaderInteraction(queryClient, interaction);
            await invalidateReaderAfterInteraction(queryClient);
        },
    });
}

export function entryArchiveMutationOptions(
    queryClient: QueryClient,
    entryId: number,
) {
    return mutationOptions({
        mutationKey: entryKeys.interaction(entryId, 'archive'),
        scope: { id: `reader-entry-${entryId}` },
        retry: false,
        mutationFn: (archived: boolean) =>
            Effect.runPromise(
                setEntryArchived({
                    entryId,
                    archived,
                    csrfToken: requireCsrfToken(ReaderClientError),
                }),
            ),
        onSuccess: async (interaction) => {
            reconcileReaderInteraction(queryClient, interaction);
            await invalidateReaderAfterInteraction(queryClient);
        },
    });
}

export function categoryReadThroughMutationOptions(
    queryClient: QueryClient,
    categoryId: number,
) {
    return mutationOptions({
        mutationKey: [
            'protected',
            'reader',
            'category-read-through',
            categoryId,
        ],
        retry: false,
        mutationFn: () =>
            Effect.runPromise(
                markCategoryReadThrough({
                    categoryId,
                    csrfToken: requireCsrfToken(ReaderClientError),
                }),
            ),
        onSuccess: async () => {
            await invalidateReaderAfterReadThrough(queryClient);
        },
    });
}

export function readThroughMutationOptions(
    queryClient: QueryClient,
    feedId: number,
) {
    return mutationOptions({
        mutationKey: [...subscriptionKeys.all, feedId, 'read-through'],
        scope: { id: `reader-feed-${feedId}` },
        retry: false,
        mutationFn: () =>
            Effect.runPromise(
                markFeedReadThrough({
                    feedId,
                    csrfToken: requireCsrfToken(ReaderClientError),
                }),
            ),
        onSuccess: async () => {
            await invalidateReaderAfterReadThrough(queryClient);
        },
    });
}

export function useEntryInteractionMutations(entryId: number) {
    const queryClient = useQueryClient();

    return {
        read: useMutation(entryReadMutationOptions(queryClient, entryId)),
        star: useMutation(entryStarMutationOptions(queryClient, entryId)),
        archive: useMutation(entryArchiveMutationOptions(queryClient, entryId)),
    };
}
