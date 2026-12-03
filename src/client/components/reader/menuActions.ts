import {
    type MutationKey,
    type MutationOptions,
    type QueryClient,
    useIsMutating,
} from '@tanstack/react-query';

import { notifyActionError, notifyDone } from './actionNotifications';

/**
 * Runs a menu action and reports its result as a notification.
 *
 * The mutation runs outside the component's lifetime: menus close, and
 * unmount their items, as soon as an item is clicked, and useMutation drops
 * per-call callbacks once its component unmounts.
 */
export function runMenuAction<TData, TVariables>(
    queryClient: QueryClient,
    options: MutationOptions<TData, Error, TVariables>,
    variables: TVariables,
    feedback: {
        readonly success: string;
        readonly failure: string;
        readonly onSuccess?: () => void;
    },
): Promise<void> {
    return queryClient
        .getMutationCache()
        .build(queryClient, options)
        .execute(variables)
        .then(
            () => {
                notifyDone(feedback.success);
                feedback.onSuccess?.();
            },
            (error: Error) => notifyActionError(feedback.failure, error),
        );
}

/**
 * Whether a mutation with this key is running. With `target`, only counts
 * mutations whose variables name that feed or category.
 */
export function useIsMutatingKey(
    mutationKey: MutationKey,
    target?: { readonly field: 'feedId' | 'categoryId'; readonly id: number },
): boolean {
    return (
        useIsMutating({
            mutationKey,
            exact: true,
            predicate:
                target === undefined
                    ? undefined
                    : (mutation) => {
                          const variables = mutation.state.variables;
                          return (
                              typeof variables === 'object' &&
                              variables !== null &&
                              target.field in variables &&
                              (variables as Record<string, unknown>)[
                                  target.field
                              ] === target.id
                          );
                      },
        }) > 0
    );
}
