import { Button, Text } from '@mantine/core';
import { IconChevronRight } from '@tabler/icons-react';
import { Link } from 'react-router';

import type {
    ManagedCategory,
    ManagedSubscription,
} from '../../api/subscriptions';
import {
    ApplicationSectionHeader,
    ApplicationSummary,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import classes from '../SubscriptionsPage.module.css';
import { SubscriptionTable } from './SubscriptionTable';
import {
    compareSubscriptions,
    countLabel,
    getSubscriptionStatus,
    type SubscriptionStatus,
} from './subscriptionStatus';

export function SubscriptionOverview({
    categories,
    onSelect,
    selectedFeedId,
    subscriptions,
}: {
    readonly categories: readonly ManagedCategory[];
    readonly onSelect: (feedId: number) => void;
    readonly selectedFeedId: number | null;
    readonly subscriptions: readonly ManagedSubscription[];
}) {
    const statuses = subscriptions.map(getSubscriptionStatus);
    const count = (status: SubscriptionStatus) =>
        statuses.filter((item) => item === status).length;
    const failingCount = count('failing');
    const goneCount = count('gone');
    const neverCount = count('never');
    const attentionSubscriptions = subscriptions
        .filter(
            (subscription) => getSubscriptionStatus(subscription) !== 'healthy',
        )
        .toSorted((left, right) =>
            compareSubscriptions(left, right, 'status', 'asc'),
        );
    const failingByCategory = new Map<number, number>();
    for (const subscription of subscriptions) {
        if (getSubscriptionStatus(subscription) === 'failing') {
            failingByCategory.set(
                subscription.categoryId,
                (failingByCategory.get(subscription.categoryId) ?? 0) + 1,
            );
        }
    }

    return (
        <>
            <ApplicationSummary
                items={[
                    {
                        label: subscriptions.length === 1 ? 'feed' : 'feeds',
                        value: subscriptions.length.toLocaleString(),
                    },
                    {
                        label: 'healthy',
                        value: count('healthy').toLocaleString(),
                    },
                    {
                        label: 'failing',
                        value: failingCount.toLocaleString(),
                        tone: failingCount > 0 ? 'failure' : undefined,
                    },
                    ...(goneCount > 0
                        ? [{ label: 'gone', value: goneCount.toLocaleString() }]
                        : []),
                    ...(neverCount > 0
                        ? [
                              {
                                  label: 'never refreshed',
                                  value: neverCount.toLocaleString(),
                              },
                          ]
                        : []),
                ]}
                label="Feed health"
            />

            <ApplicationWorkSurface>
                <ApplicationSectionHeader
                    actions={
                        <Button
                            component={Link}
                            rightSection={
                                <IconChevronRight
                                    aria-hidden="true"
                                    size={14}
                                />
                            }
                            size="xs"
                            to="/settings/subscriptions"
                            variant="default"
                        >
                            Open feed audit
                        </Button>
                    }
                    description="Feeds that failed, disappeared, or never refreshed."
                    title="Needs attention"
                />
                {attentionSubscriptions.length === 0 ? (
                    <Text c="dimmed" size="sm">
                        All feeds are refreshing normally.
                    </Text>
                ) : (
                    <div className={classes.tableFrame}>
                        <SubscriptionTable
                            onSelect={onSelect}
                            selectedFeedId={selectedFeedId}
                            subscriptions={attentionSubscriptions}
                        />
                    </div>
                )}
            </ApplicationWorkSurface>

            <ApplicationWorkSurface>
                <ApplicationSectionHeader title="Categories" />
                {categories.length === 0 ? (
                    <Text c="dimmed" size="sm">
                        No categories yet.
                    </Text>
                ) : (
                    <ul className={classes.categoryList}>
                        {categories.map((category) => {
                            const failing =
                                failingByCategory.get(category.id) ?? 0;
                            return (
                                <li
                                    className={classes.categoryItem}
                                    key={category.id}
                                >
                                    <span className={classes.categoryName}>
                                        {category.name}
                                    </span>
                                    <span className={classes.categoryCounts}>
                                        {failing > 0 && (
                                            <span
                                                className={
                                                    classes.categoryFailing
                                                }
                                            >
                                                {failing.toLocaleString()}{' '}
                                                failing
                                            </span>
                                        )}
                                        <span>
                                            {countLabel(
                                                category.subscriptionCount,
                                                'feed',
                                                'feeds',
                                            )}
                                        </span>
                                    </span>
                                </li>
                            );
                        })}
                    </ul>
                )}
            </ApplicationWorkSurface>
        </>
    );
}
