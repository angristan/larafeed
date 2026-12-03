import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
    ApplicationContent,
    ApplicationPage,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { adminOverviewQueryOptions } from '../queries/account';
import { AccessLinksSection } from './admin/AccessLinksSection';
import { EnrollmentForm } from './admin/EnrollmentForm';
import { SecurityEventsSection } from './admin/SecurityEventsSection';
import { UsersSection } from './admin/UsersSection';

export function AdminUsersPage() {
    const overview = useQuery(adminOverviewQueryOptions);
    const queryClient = useQueryClient();
    const [session] = useState(() =>
        queryClient.getQueryData<{
            authenticated: boolean;
            user?: { id: number };
        }>(['auth', 'session']),
    );
    const currentUserId = session?.user?.id ?? -1;
    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="Administration"
            settingsNavigation
        >
            <ApplicationContent
                description="Invite people, recover accounts and review sign-in activity."
                title="Administration"
            >
                <ApplicationWorkSurface>
                    <UsersSection
                        currentUserId={currentUserId}
                        overview={overview}
                    />
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <EnrollmentForm />
                </ApplicationWorkSurface>

                {overview.data !== undefined && (
                    <>
                        <ApplicationWorkSurface>
                            <AccessLinksSection
                                accessLinks={overview.data.accessLinks}
                            />
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <SecurityEventsSection
                                events={overview.data.securityEvents}
                            />
                        </ApplicationWorkSurface>
                    </>
                )}
            </ApplicationContent>
        </ApplicationPage>
    );
}
