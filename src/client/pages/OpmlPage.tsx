import { Button } from '@mantine/core';
import { IconDownload } from '@tabler/icons-react';

import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { ImportForm } from './opml/ImportForm';
import { ImportProgressSection } from './opml/ImportProgress';

export function OpmlPage() {
    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="Import & export"
            settingsNavigation
        >
            <ApplicationSettingsContent
                description="Move subscription lists into or out of Larafeed with OPML files."
                title="Import & export"
            >
                <ApplicationWorkSurface>
                    <ImportForm />
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <ImportProgressSection />
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <section aria-labelledby="opml-export-heading">
                        <ApplicationSectionHeader
                            description="Download your subscriptions and categories as an OPML file."
                            title={
                                <span id="opml-export-heading">
                                    Export OPML
                                </span>
                            }
                        />
                        <Button
                            component="a"
                            download="feeds.opml"
                            href="/api/opml/export"
                            leftSection={
                                <IconDownload aria-hidden="true" size={16} />
                            }
                            variant="default"
                        >
                            Download OPML
                        </Button>
                    </section>
                </ApplicationWorkSurface>
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
