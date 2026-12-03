import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router';

import {
    ApplicationPage,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { accountQueryOptions } from '../queries/account';
import { DangerSection } from './security/DangerSection';
import { PasskeysSection } from './security/PasskeysSection';
import { ProfileSection } from './security/ProfileSection';

export function SecurityPage() {
    const profile = useQuery(accountQueryOptions);
    const location = useLocation();
    const section = location.hash === '#security' ? 'security' : 'profile';
    const title = section === 'security' ? 'Security' : 'Profile';

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle={title}
            settingsNavigation
        >
            <ApplicationSettingsContent title={title}>
                {section === 'security' ? (
                    <PasskeysSection />
                ) : (
                    <>
                        <ApplicationWorkSurface>
                            <ProfileSection />
                        </ApplicationWorkSurface>
                        {profile.data !== undefined && (
                            <DangerSection
                                userId={profile.data.id}
                                username={profile.data.username}
                            />
                        )}
                    </>
                )}
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
