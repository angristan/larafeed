import { Menu, TextInput } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconCheck, IconPencil, IconTrash } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import { categoryReadThroughMutationOptions } from '../../queries/readerMutations';
import {
    deleteCategoryMutationOptions,
    updateCategoryMutationOptions,
} from '../../queries/subscriptions';
import { notifyDone } from './actionNotifications';
import { ManagementMenu } from './ManagementMenu';
import { ModalActions } from './ModalActions';
import { runMenuAction, useIsMutatingKey } from './menuActions';

function CategoryRenameForm({
    categoryId,
    name,
    modalId,
}: {
    readonly categoryId: number;
    readonly name: string;
    readonly modalId: string;
}) {
    const queryClient = useQueryClient();
    const update = useMutation(updateCategoryMutationOptions(queryClient));
    const [nextName, setNextName] = useState(name);

    return (
        <form
            onSubmit={(event) => {
                event.preventDefault();
                const normalized = nextName.trim();
                if (normalized === '') return;
                update.mutate(
                    { categoryId, name: normalized },
                    {
                        onSuccess: () => {
                            modals.close(modalId);
                            notifyDone(`Renamed the category to ${normalized}`);
                        },
                    },
                );
            }}
        >
            <TextInput
                autoFocus
                error={update.error?.message}
                label="Category name"
                maxLength={255}
                onChange={(event) => setNextName(event.currentTarget.value)}
                required
                value={nextName}
            />
            <ModalActions
                onCancel={() => modals.close(modalId)}
                submitDisabled={nextName.trim() === ''}
                submitLabel="Save"
                submitLoading={update.isPending}
            />
        </form>
    );
}

interface CategoryActionsProps {
    readonly categoryId: number;
    readonly name: string;
    readonly unreadCount: number;
    readonly feedCount: number;
    readonly feedIds: readonly number[];
}

// Mounted only while the category menu is open.
function CategoryActionsMenuItems({
    categoryId,
    name,
    feedCount,
    feedIds,
}: Omit<CategoryActionsProps, 'unreadCount'>) {
    const queryClient = useQueryClient();
    const category = { field: 'categoryId', id: categoryId } as const;
    const markReadOptions = categoryReadThroughMutationOptions(
        queryClient,
        categoryId,
    );
    const updateKey = updateCategoryMutationOptions(queryClient).mutationKey;
    const removeOptions = deleteCategoryMutationOptions(queryClient);
    const markReadPending = useIsMutatingKey(markReadOptions.mutationKey);
    const updatePending = useIsMutatingKey(updateKey, category);
    const removePending = useIsMutatingKey(removeOptions.mutationKey, category);

    const openRename = () => {
        const modalId = `category-rename-${categoryId}`;
        modals.open({
            modalId,
            centered: true,
            title: 'Rename category',
            children: (
                <CategoryRenameForm
                    categoryId={categoryId}
                    modalId={modalId}
                    name={name}
                />
            ),
        });
    };

    return (
        <>
            <Menu.Label>Manage category</Menu.Label>
            <Menu.Item
                disabled={markReadPending || feedIds.length === 0}
                leftSection={<IconCheck size={14} />}
                onClick={() =>
                    runMenuAction(queryClient, markReadOptions, undefined, {
                        success: `Marked ${name} as read`,
                        failure: 'Could not mark the category as read',
                    })
                }
            >
                Mark feeds as read
            </Menu.Item>
            <Menu.Item
                disabled={updatePending}
                leftSection={<IconPencil size={14} />}
                onClick={openRename}
            >
                Rename category
            </Menu.Item>
            <Menu.Divider />
            <Menu.Item
                color="red"
                disabled={feedCount > 0 || removePending}
                leftSection={<IconTrash size={14} />}
                onClick={() =>
                    runMenuAction(
                        queryClient,
                        removeOptions,
                        { categoryId },
                        {
                            success: `Deleted the ${name} category`,
                            failure: `Could not delete the ${name} category`,
                        },
                    )
                }
            >
                {feedCount > 0
                    ? 'Delete (needs to be empty)'
                    : 'Delete category'}
            </Menu.Item>
        </>
    );
}

export function CategoryActions({
    unreadCount,
    ...props
}: CategoryActionsProps) {
    return (
        <ManagementMenu
            label={`Manage ${props.name} category`}
            unreadCount={unreadCount}
        >
            <CategoryActionsMenuItems {...props} />
        </ManagementMenu>
    );
}
