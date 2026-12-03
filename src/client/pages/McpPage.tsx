import { Group, Loader, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import { useLocation } from 'react-router';

import { authorizationReturnTarget } from '../auth/returnTo';
import {
    ApplicationPage,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import { RetryAlert } from '../components/ErrorAlert';
import { mcpSettingsQueryOptions } from '../queries/mcp';
import { ConnectAppSection } from './mcp/ConnectAppSection';
import { ConnectedApps } from './mcp/ConnectedApps';
import { McpAccessToggle } from './mcp/McpAccessToggle';

export function McpPage() {
    const location = useLocation();
    const settingsQuery = useQuery(mcpSettingsQueryOptions);
    const settings = settingsQuery.data;
    // The authorization page links here when MCP access is off.
    const returnTo = authorizationReturnTarget(location.search);

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="MCP"
            settingsNavigation
        >
            <ApplicationSettingsContent
                description="Let AI assistants read your feeds and manage your reading through the Model Context Protocol."
                title="MCP"
            >
                {settingsQuery.isPending && (
                    <Group aria-live="polite" gap="xs" role="status">
                        <Loader size="xs" />
                        <Text c="dimmed" size="sm">
                            Loading MCP settings…
                        </Text>
                    </Group>
                )}

                {settingsQuery.isError && (
                    <RetryAlert
                        error={settingsQuery.error}
                        onRetry={() => void settingsQuery.refetch()}
                        title="MCP settings are unavailable"
                    />
                )}

                {settings !== undefined && (
                    <>
                        <ApplicationWorkSurface>
                            <McpAccessToggle
                                returnTo={returnTo}
                                settings={settings}
                            />
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <ConnectAppSection
                                endpointUrl={settings.endpointUrl}
                            />
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <ConnectedApps settings={settings} />
                        </ApplicationWorkSurface>
                    </>
                )}
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
