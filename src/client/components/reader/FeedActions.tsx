import { Menu, Text } from '@mantine/core';
import { modals } from '@mantine/modals';
import {
    IconCheck,
    IconExternalLink,
    IconPencil,
    IconPhoto,
    IconRefresh,
    IconRss,
    IconTrash,
} from '@tabler/icons-react';
import { useQueryClient } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import type { ReaderSubscriptionList } from '../../api/reader';
import type {
    ManagedCategory,
    ManagedSubscription,
} from '../../api/subscriptions';
import { readThroughMutationOptions } from '../../queries/readerMutations';
import {
    refreshFaviconMutationOptions,
    refreshSubscriptionMutationOptions,
    unsubscribeMutationOptions,
} from '../../queries/subscriptions';
import { feedRefreshQueuedMessage } from './actionNotifications';
import { FeedEditForm } from './FeedEditForm';
import { ManagementMenu } from './ManagementMenu';
import { runMenuAction, useIsMutatingKey } from './menuActions';

// The feed menu only needs these fields, so the entry toolbar can show it
// before the subscription list or management data has loaded.
type FeedActionSubscription = Pick<
    ReaderSubscriptionList['subscriptions'][number],
    'feedId' | 'feedName' | 'customFeedName' | 'unreadCount'
>;

// Mounted only while the feed menu is open, so a closed menu in each sidebar
// row costs no mutation observers.
function FeedActionsMenuItems({
    subscription,
    managed,
    categories,
    onUnsubscribed,
}: {
    readonly subscription: FeedActionSubscription;
    readonly managed: ManagedSubscription | undefined;
    readonly categories: readonly ManagedCategory[];
    readonly onUnsubscribed?: () => void;
}) {
    const queryClient = useQueryClient();
    const { feedId } = subscription;
    const feed = { field: 'feedId', id: feedId } as const;
    const feedName = subscription.customFeedName ?? subscription.feedName;
    const refreshOptions = refreshSubscriptionMutationOptions(queryClient);
    const refreshFaviconOptions = refreshFaviconMutationOptions(queryClient);
    const unsubscribeOptions = unsubscribeMutationOptions(queryClient);
    const markReadOptions = readThroughMutationOptions(queryClient, feedId);
    const refreshPending = useIsMutatingKey(refreshOptions.mutationKey, feed);
    const refreshFaviconPending = useIsMutatingKey(
        refreshFaviconOptions.mutationKey,
        feed,
    );
    const unsubscribePending = useIsMutatingKey(
        unsubscribeOptions.mutationKey,
        feed,
    );
    const markReadPending = useIsMutatingKey(markReadOptions.mutationKey);

    const openEdit = () => {
        if (managed === undefined) return;
        const modalId = `feed-edit-${managed.feedId}`;
        modals.open({
            modalId,
            title: 'Edit feed',
            children: (
                <FeedEditForm
                    categories={categories}
                    managed={managed}
                    modalId={modalId}
                />
            ),
        });
    };

    const confirmUnsubscribe = () =>
        modals.openConfirmModal({
            title: 'Unsubscribe from feed?',
            children: (
                <Text size="sm">
                    Remove <strong>{feedName}</strong> from Larafeed? Existing
                    entries from the feed will no longer appear in your reader.
                </Text>
            ),
            labels: { confirm: 'Unsubscribe', cancel: 'Cancel' },
            confirmProps: { color: 'red' },
            onConfirm: () =>
                runMenuAction(
                    queryClient,
                    unsubscribeOptions,
                    { feedId },
                    {
                        success: `Unsubscribed from ${feedName}`,
                        failure: 'Could not unsubscribe',
                        onSuccess: onUnsubscribed,
                    },
                ),
        });

    return (
        <>
            <Menu.Label>Manage feed</Menu.Label>
            <Menu.Item
                component="a"
                disabled={managed?.siteUrl == null}
                href={managed?.siteUrl ?? undefined}
                leftSection={<IconExternalLink size={14} />}
                rel="noreferrer"
                target="_blank"
            >
                Open website
            </Menu.Item>
            <Menu.Item
                component="a"
                disabled={managed === undefined}
                href={managed?.feedUrl}
                leftSection={<IconRss size={14} />}
                rel="noreferrer"
                target="_blank"
            >
                Open feed
            </Menu.Item>
            <Menu.Divider />
            <Menu.Item
                disabled={markReadPending}
                leftSection={<IconCheck size={14} />}
                onClick={() =>
                    runMenuAction(queryClient, markReadOptions, undefined, {
                        success: `Marked ${feedName} as read`,
                        failure: 'Could not mark the feed as read',
                    })
                }
            >
                Mark as read
            </Menu.Item>
            <Menu.Item
                disabled={refreshPending}
                leftSection={<IconRefresh size={14} />}
                onClick={() =>
                    runMenuAction(
                        queryClient,
                        refreshOptions,
                        { feedId },
                        {
                            success: feedRefreshQueuedMessage(feedName),
                            failure: 'Could not refresh the feed',
                        },
                    )
                }
            >
                Request refresh
            </Menu.Item>
            <Menu.Item
                disabled={refreshFaviconPending}
                leftSection={<IconPhoto size={14} />}
                onClick={() =>
                    runMenuAction(
                        queryClient,
                        refreshFaviconOptions,
                        { feedId },
                        {
                            success: 'Favicon refresh queued',
                            failure: 'Could not refresh the favicon',
                        },
                    )
                }
            >
                Refresh favicon
            </Menu.Item>
            <Menu.Item
                disabled={managed === undefined}
                leftSection={<IconPencil size={14} />}
                onClick={openEdit}
            >
                Edit feed
            </Menu.Item>
            <Menu.Divider />
            <Menu.Item
                color="red"
                disabled={unsubscribePending}
                leftSection={<IconTrash size={14} />}
                onClick={confirmUnsubscribe}
            >
                Unsubscribe
            </Menu.Item>
        </>
    );
}

export function FeedActions({
    subscription,
    managed,
    categories,
    onUnsubscribed,
    showCount = false,
    entrySection,
    trigger = 'inline',
}: {
    readonly subscription: FeedActionSubscription;
    readonly managed: ManagedSubscription | undefined;
    readonly categories: readonly ManagedCategory[];
    readonly onUnsubscribed?: () => void;
    readonly showCount?: boolean;
    readonly entrySection?: ReactNode;
    readonly trigger?: 'inline' | 'toolbar';
}) {
    return (
        <ManagementMenu
            label={
                trigger === 'toolbar'
                    ? 'More entry and feed actions'
                    : `Manage ${subscription.customFeedName ?? subscription.feedName}`
            }
            trigger={trigger}
            unreadCount={showCount ? subscription.unreadCount : undefined}
        >
            {entrySection}
            <FeedActionsMenuItems
                categories={categories}
                managed={managed}
                onUnsubscribed={onUnsubscribed}
                subscription={subscription}
            />
        </ManagementMenu>
    );
}
