import {
    Anchor,
    Button,
    Drawer,
    Group,
    Stack,
    Table,
    Text,
} from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import type { ManagedSubscription } from '../../api/subscriptions';
import {
    ApplicationSectionHeader,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import {
    feedRefreshQueuedMessage,
    notifyActionError,
    notifyDone,
} from '../../components/reader/actionNotifications';
import { FeedFavicon } from '../../components/reader/FeedFavicon';
import { refreshSubscriptionMutationOptions } from '../../queries/subscriptions';
import classes from '../SubscriptionsPage.module.css';
import { MoveFeedSection } from './MoveFeedSection';
import { StatusLabel } from './SubscriptionTable';
import {
    countLabel,
    displayName,
    formatAbsolute,
    formatRelative,
    getSubscriptionStatus,
} from './subscriptionStatus';

function RefreshTime({ timestamp }: { readonly timestamp: number | null }) {
    if (timestamp === null) return 'Never';
    return (
        <>
            {formatRelative(timestamp)}{' '}
            <Text c="dimmed" component="span" size="sm">
                ({formatAbsolute(timestamp)})
            </Text>
        </>
    );
}

/** The details the table leaves out: links, both refresh times, the
 * original name of a renamed feed. */
function SubscriptionFacts({
    subscription,
}: {
    readonly subscription: ManagedSubscription;
}) {
    return (
        <dl className={classes.facts}>
            <dt>Category</dt>
            <dd>{subscription.categoryName}</dd>
            <dt>Entries</dt>
            <dd>{subscription.entryCount.toLocaleString()}</dd>
            {subscription.customFeedName !== null && (
                <>
                    <dt>Original name</dt>
                    <dd>{subscription.feedName}</dd>
                </>
            )}
            <dt>Last success</dt>
            <dd>
                <RefreshTime timestamp={subscription.lastSuccessfulRefreshAt} />
            </dd>
            <dt>Last failure</dt>
            <dd>
                <RefreshTime timestamp={subscription.lastFailedRefreshAt} />
            </dd>
            {subscription.siteUrl !== null && (
                <>
                    <dt>Website</dt>
                    <dd>
                        <Anchor
                            href={subscription.siteUrl}
                            rel="noreferrer"
                            size="sm"
                            target="_blank"
                        >
                            {subscription.siteUrl}
                        </Anchor>
                    </dd>
                </>
            )}
            <dt>Feed</dt>
            <dd>
                <Anchor
                    href={subscription.feedUrl}
                    rel="noreferrer"
                    size="sm"
                    target="_blank"
                >
                    {subscription.feedUrl}
                </Anchor>
            </dd>
        </dl>
    );
}

export function SubscriptionDrawer({
    subscription,
    onClose,
    onMoved,
}: {
    readonly subscription: ManagedSubscription | null;
    readonly onClose: () => void;
    readonly onMoved: (feedId: number) => void;
}) {
    const queryClient = useQueryClient();
    const refresh = useMutation(
        refreshSubscriptionMutationOptions(queryClient),
    );
    const status =
        subscription === null ? null : getSubscriptionStatus(subscription);

    return (
        <Drawer
            onClose={onClose}
            opened={subscription !== null}
            position="right"
            size="lg"
            title={
                subscription === null ? (
                    'Subscription'
                ) : (
                    <span className={classes.drawerTitle}>
                        <FeedFavicon
                            isDark={subscription.faviconIsDark}
                            name={displayName(subscription)}
                            size={20}
                            src={subscription.faviconUrl}
                        />
                        <span>{displayName(subscription)}</span>
                    </span>
                )
            }
        >
            {subscription !== null && status !== null && (
                <Stack gap="xl">
                    <Stack gap="xs">
                        <Group align="center" justify="space-between">
                            <span className={classes.drawerStatus}>
                                <StatusLabel status={status} />
                                {subscription.consecutiveFailures > 0 && (
                                    <span className={classes.drawerStatusMeta}>
                                        {countLabel(
                                            subscription.consecutiveFailures,
                                            'failure',
                                            'failures',
                                        )}{' '}
                                        in a row
                                    </span>
                                )}
                            </span>
                            <Button
                                leftSection={<IconRefresh size={14} />}
                                loading={refresh.isPending}
                                onClick={() =>
                                    refresh.mutate(
                                        { feedId: subscription.feedId },
                                        {
                                            onSuccess: () =>
                                                notifyDone(
                                                    feedRefreshQueuedMessage(
                                                        displayName(
                                                            subscription,
                                                        ),
                                                    ),
                                                ),
                                            onError: (error) =>
                                                notifyActionError(
                                                    'Could not refresh the feed',
                                                    error,
                                                ),
                                        },
                                    )
                                }
                                size="xs"
                                variant="default"
                            >
                                Refresh feed
                            </Button>
                        </Group>
                        {subscription.lastErrorMessage !== null && (
                            <div className={classes.latestError}>
                                <Text c="dimmed" size="xs">
                                    Latest error
                                </Text>
                                <Text size="sm">
                                    {subscription.lastErrorMessage}
                                </Text>
                            </div>
                        )}
                    </Stack>

                    <ApplicationWorkSurface>
                        <ApplicationSectionHeader title="Details" />
                        <Stack gap="md">
                            <SubscriptionFacts subscription={subscription} />
                            <MoveFeedSection
                                // A different subscription starts with a closed form.
                                key={subscription.feedId}
                                onMoved={onMoved}
                                subscription={subscription}
                            />
                        </Stack>
                    </ApplicationWorkSurface>

                    <RefreshHistory refreshes={subscription.refreshes} />
                </Stack>
            )}
        </Drawer>
    );
}

function RefreshHistory({
    refreshes,
}: {
    readonly refreshes: ManagedSubscription['refreshes'];
}) {
    return (
        <ApplicationWorkSurface>
            <ApplicationSectionHeader
                actions={
                    <Text c="dimmed" size="xs">
                        Last{' '}
                        {countLabel(refreshes.length, 'attempt', 'attempts')}
                    </Text>
                }
                title="Recent refreshes"
            />
            {refreshes.length === 0 ? (
                <Text c="dimmed" size="sm">
                    No refresh attempts recorded yet.
                </Text>
            ) : (
                <Table className={`${classes.table} ${classes.refreshTable}`}>
                    <Table.Thead>
                        <Table.Tr>
                            <Table.Th>Refreshed at</Table.Th>
                            <Table.Th>Result</Table.Th>
                            <Table.Th ta="right">New</Table.Th>
                            <Table.Th>Error</Table.Th>
                        </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                        {refreshes.map((record) => (
                            <Table.Tr key={record.id}>
                                <Table.Td className={classes.refreshTime}>
                                    {formatAbsolute(record.refreshedAt)}
                                </Table.Td>
                                <Table.Td>
                                    <span
                                        className={classes.refreshResult}
                                        data-failed={
                                            !record.successful || undefined
                                        }
                                    >
                                        {record.successful
                                            ? record.notModified
                                                ? 'Not modified'
                                                : 'Success'
                                            : 'Failed'}
                                    </span>
                                </Table.Td>
                                <Table.Td ta="right">
                                    {record.entriesCreated.toLocaleString()}
                                </Table.Td>
                                <Table.Td className={classes.refreshError}>
                                    {record.errorMessage ?? '—'}
                                </Table.Td>
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            )}
        </ApplicationWorkSurface>
    );
}
