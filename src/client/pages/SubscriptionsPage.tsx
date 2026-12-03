import { Alert, Button, Group, Loader, NavLink, Text } from '@mantine/core';
import { IconListDetails, IconTable } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';

import {
    ApplicationContent,
    ApplicationPage,
    ApplicationSidebarHeader,
    ApplicationSidebarNavigation,
} from '../components/ApplicationPage';
import { subscriptionManagementQueryOptions } from '../queries/subscriptions';
import classes from './SubscriptionsPage.module.css';
import { AuditToolbar } from './subscriptions/AuditToolbar';
import { SubscriptionDrawer } from './subscriptions/SubscriptionDrawer';
import { SubscriptionOverview } from './subscriptions/SubscriptionOverview';
import { SubscriptionTable } from './subscriptions/SubscriptionTable';
import { useAuditFilters } from './subscriptions/useAuditFilters';

type SubscriptionView = 'overview' | 'audit';

const subscriptionViews = [
    {
        view: 'overview',
        label: 'Overview',
        icon: IconListDetails,
        to: '/settings/subscriptions/overview',
    },
    {
        view: 'audit',
        label: 'Feed audit',
        icon: IconTable,
        to: '/settings/subscriptions',
    },
] as const;

function SubscriptionsSidebar({ view }: { readonly view: SubscriptionView }) {
    return (
        <>
            <ApplicationSidebarHeader title="Subscriptions" />
            <ApplicationSidebarNavigation>
                {subscriptionViews.map((item) => {
                    const Icon = item.icon;
                    const active = view === item.view;
                    return (
                        <NavLink
                            active={active}
                            aria-current={active ? 'page' : undefined}
                            component={Link}
                            key={item.view}
                            label={item.label}
                            leftSection={
                                <Icon
                                    aria-hidden="true"
                                    size={16}
                                    stroke={1.5}
                                />
                            }
                            to={item.to}
                        />
                    );
                })}
            </ApplicationSidebarNavigation>
        </>
    );
}

/**
 * Loading, error and stale-data notices for the management query. The audit
 * view places them in its grid, the overview stacks them.
 */
function ManagementQueryState({
    view,
    hasData,
    isPending,
    error,
}: {
    readonly view: SubscriptionView;
    readonly hasData: boolean;
    readonly isPending: boolean;
    readonly error: Error | null;
}) {
    const audit = view === 'audit';
    return (
        <>
            {error !== null && hasData && (
                <Alert
                    className={audit ? classes.inlineAlert : undefined}
                    color="red"
                    title="Subscription data may be outdated"
                >
                    {error.message}
                </Alert>
            )}
            {isPending && !hasData && (
                <Group
                    className={audit ? classes.stateRegion : undefined}
                    gap="xs"
                    role="status"
                >
                    <Loader size="sm" />
                    <Text c="dimmed" size="sm">
                        Loading subscriptions…
                    </Text>
                </Group>
            )}
            {error !== null && !hasData && (
                <Alert
                    className={audit ? classes.stateRegion : undefined}
                    color="red"
                    title="Subscriptions are unavailable"
                >
                    {error.message}
                </Alert>
            )}
        </>
    );
}

function SubscriptionWorkspace({ view }: { readonly view: SubscriptionView }) {
    const management = useQuery(subscriptionManagementQueryOptions);
    const data = management.data;
    const subscriptions = data?.subscriptions ?? [];
    const categories = data?.categories ?? [];
    const filters = useAuditFilters(subscriptions);
    const [selectedFeedId, setSelectedFeedId] = useState<number | null>(null);
    const selected =
        subscriptions.find((item) => item.feedId === selectedFeedId) ?? null;

    const queryState = (
        <ManagementQueryState
            error={management.error}
            hasData={data !== undefined}
            isPending={management.isPending}
            view={view}
        />
    );

    return (
        <ApplicationPage
            activePage="subscriptions"
            sidebar={<SubscriptionsSidebar view={view} />}
        >
            <SubscriptionDrawer
                onClose={() => setSelectedFeedId(null)}
                onMoved={setSelectedFeedId}
                subscription={selected}
            />
            <ApplicationContent
                title={
                    view === 'overview' ? 'Subscription overview' : 'Feed audit'
                }
            >
                {view === 'overview' && (
                    <>
                        {queryState}
                        {data !== undefined && (
                            <SubscriptionOverview
                                categories={categories}
                                onSelect={setSelectedFeedId}
                                selectedFeedId={selectedFeedId}
                                subscriptions={subscriptions}
                            />
                        )}
                    </>
                )}

                {view === 'audit' && (
                    <div className={classes.audit}>
                        <AuditToolbar
                            categories={categories}
                            filters={filters}
                            isFetching={
                                data !== undefined && management.isFetching
                            }
                            totalCount={subscriptions.length}
                        />
                        {queryState}
                        {data !== undefined && (
                            <SubscriptionTable
                                onSelect={setSelectedFeedId}
                                selectedFeedId={selectedFeedId}
                                sort={{
                                    field: filters.sortField,
                                    direction: filters.sortDirection,
                                    onSort: filters.onSort,
                                }}
                                emptyState={
                                    <Group gap="sm">
                                        <Text c="dimmed" size="sm">
                                            No subscriptions match the current
                                            filters.
                                        </Text>
                                        {/* On a phone the toolbar's Reset is
                                            folded away with the filters. */}
                                        {filters.isFiltered && (
                                            <Button
                                                onClick={filters.onReset}
                                                size="xs"
                                                variant="default"
                                            >
                                                Reset filters
                                            </Button>
                                        )}
                                    </Group>
                                }
                                subscriptions={filters.filtered}
                            />
                        )}
                    </div>
                )}
            </ApplicationContent>
        </ApplicationPage>
    );
}

export function SubscriptionsPage() {
    return <SubscriptionWorkspace view="audit" />;
}

export function SubscriptionOverviewPage() {
    return <SubscriptionWorkspace view="overview" />;
}
