import {
    ActionIcon,
    Alert,
    Badge,
    Button,
    Code,
    CopyButton,
    Group,
    Loader,
    Modal,
    Stack,
    Switch,
    Text,
    Tooltip,
} from '@mantine/core';
import {
    IconArrowRight,
    IconCheck,
    IconCopy,
    IconRefresh,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { useLocation } from 'react-router';

import type { McpConnectedClient } from '../api/mcp';
import { authorizationReturnTarget } from '../auth/returnTo';
import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import {
    disconnectMcpClientMutationOptions,
    mcpSettingsQueryOptions,
    updateMcpSettingsMutationOptions,
} from '../queries/mcp';
import classes from './McpPage.module.css';

const dateFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
});

function ConnectedClientRow({
    client,
    onDisconnect,
}: {
    readonly client: McpConnectedClient;
    readonly onDisconnect: (client: McpConnectedClient) => void;
}) {
    const canWrite = client.scopes.includes('mcp:write');
    return (
        <li className={classes.row}>
            <div className={classes.rowText}>
                <Group gap="xs">
                    <Text fw={600} size="sm">
                        {client.clientName}
                    </Text>
                    <Badge color="gray" size="sm">
                        {canWrite ? 'Read and write' : 'Read only'}
                    </Badge>
                </Group>
                <Text c="dimmed" size="xs">
                    {client.clientDomain === null
                        ? 'Unverified app name'
                        : `Published by ${client.clientDomain}`}
                    {' · '}
                    connected {dateFormatter.format(new Date(client.createdAt))}
                    {client.expiresAt === null
                        ? ''
                        : ` · expires ${dateFormatter.format(new Date(client.expiresAt))} unless used`}
                </Text>
            </div>
            <Button
                aria-label={`Disconnect ${client.clientName}`}
                color="red"
                onClick={() => onDisconnect(client)}
                size="compact-sm"
                variant="subtle"
            >
                Disconnect
            </Button>
        </li>
    );
}

export function McpPage() {
    const queryClient = useQueryClient();
    const location = useLocation();
    const settingsQuery = useQuery(mcpSettingsQueryOptions);
    const updateMutation = useMutation(
        updateMcpSettingsMutationOptions(queryClient),
    );
    const disconnectMutation = useMutation(
        disconnectMcpClientMutationOptions(queryClient),
    );
    const [confirmingDisable, setConfirmingDisable] = useState(false);
    const [clientToDisconnect, setClientToDisconnect] =
        useState<McpConnectedClient | null>(null);

    const settings = settingsQuery.data;
    // The authorization page links here when MCP access is off.
    const returnTo = authorizationReturnTarget(location.search);

    const handleToggle = (enabled: boolean) => {
        updateMutation.reset();
        // Turning MCP off disconnects every client, so confirm when there is
        // anything to lose.
        if (!enabled && (settings?.clients.length ?? 0) > 0) {
            setConfirmingDisable(true);
            return;
        }
        updateMutation.mutate(enabled);
    };

    const confirmDisable = () => {
        updateMutation.mutate(false, {
            onSuccess: () => setConfirmingDisable(false),
        });
    };

    const confirmDisconnect = () => {
        if (clientToDisconnect === null) return;
        disconnectMutation.mutate(clientToDisconnect.grantId, {
            onSuccess: () => setClientToDisconnect(null),
        });
    };

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="MCP"
            settingsNavigation
        >
            <Modal
                centered
                closeOnClickOutside={!updateMutation.isPending}
                closeOnEscape={!updateMutation.isPending}
                onClose={() => setConfirmingDisable(false)}
                opened={confirmingDisable}
                title="Turn off MCP access?"
            >
                <Stack gap="md">
                    <Text size="sm">
                        All {settings?.clients.length ?? 0} connected apps lose
                        access immediately. Turning MCP on again does not
                        reconnect them.
                    </Text>
                    {updateMutation.isError && (
                        <Alert color="red" role="alert" title="Not changed">
                            {updateMutation.error.message}
                        </Alert>
                    )}
                    <Group justify="flex-end">
                        <Button
                            disabled={updateMutation.isPending}
                            onClick={() => setConfirmingDisable(false)}
                            variant="default"
                        >
                            Cancel
                        </Button>
                        <Button
                            color="red"
                            loading={updateMutation.isPending}
                            variant="filled"
                            onClick={confirmDisable}
                        >
                            Turn off and disconnect
                        </Button>
                    </Group>
                </Stack>
            </Modal>

            <Modal
                centered
                closeOnClickOutside={!disconnectMutation.isPending}
                closeOnEscape={!disconnectMutation.isPending}
                onClose={() => setClientToDisconnect(null)}
                opened={clientToDisconnect !== null}
                title="Disconnect app?"
            >
                <Stack gap="md">
                    <Text size="sm">
                        <strong>{clientToDisconnect?.clientName}</strong> loses
                        access immediately. You can connect it again later.
                    </Text>
                    {disconnectMutation.isError && (
                        <Alert
                            color="red"
                            role="alert"
                            title="Not disconnected"
                        >
                            {disconnectMutation.error.message}
                        </Alert>
                    )}
                    <Group justify="flex-end">
                        <Button
                            disabled={disconnectMutation.isPending}
                            onClick={() => setClientToDisconnect(null)}
                            variant="default"
                        >
                            Cancel
                        </Button>
                        <Button
                            color="red"
                            loading={disconnectMutation.isPending}
                            variant="filled"
                            onClick={confirmDisconnect}
                        >
                            Disconnect
                        </Button>
                    </Group>
                </Stack>
            </Modal>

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
                    <Alert
                        color="red"
                        role="alert"
                        title="MCP settings are unavailable"
                    >
                        <Stack align="flex-start" gap="sm">
                            <Text size="sm">{settingsQuery.error.message}</Text>
                            <Button
                                leftSection={
                                    <IconRefresh aria-hidden="true" size={16} />
                                }
                                onClick={() => void settingsQuery.refetch()}
                                size="xs"
                                variant="default"
                            >
                                Retry
                            </Button>
                        </Stack>
                    </Alert>
                )}

                {settings !== undefined && (
                    <>
                        <ApplicationWorkSurface>
                            <Stack gap="md">
                                <Switch
                                    checked={settings.enabled}
                                    description="Off by default. While off, apps cannot connect and existing connections stop working."
                                    disabled={updateMutation.isPending}
                                    label="Allow MCP access"
                                    onChange={(event) =>
                                        handleToggle(
                                            event.currentTarget.checked,
                                        )
                                    }
                                />
                                {updateMutation.isError &&
                                    !confirmingDisable && (
                                        <Alert
                                            color="red"
                                            role="alert"
                                            title="Not changed"
                                        >
                                            {updateMutation.error.message}
                                        </Alert>
                                    )}
                                {settings.enabled && returnTo !== null && (
                                    <Alert
                                        color="gray"
                                        title="Finish connecting your app"
                                    >
                                        <Stack align="flex-start" gap="sm">
                                            <Text size="sm">
                                                MCP access is on. Continue to
                                                review what the app can do.
                                            </Text>
                                            <Button
                                                component="a"
                                                href={returnTo}
                                                rightSection={
                                                    <IconArrowRight
                                                        aria-hidden="true"
                                                        size={16}
                                                    />
                                                }
                                                size="xs"
                                                variant="filled"
                                            >
                                                Continue
                                            </Button>
                                        </Stack>
                                    </Alert>
                                )}
                            </Stack>
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <section aria-labelledby="mcp-connect-heading">
                                <ApplicationSectionHeader
                                    description="Add this URL as a remote MCP server (Streamable HTTP) in your MCP client. The client opens Larafeed in your browser so you can approve access."
                                    title={
                                        <span id="mcp-connect-heading">
                                            Connect an app
                                        </span>
                                    }
                                />
                                <Stack gap="sm">
                                    <Group gap={4} wrap="nowrap">
                                        <Code
                                            aria-label="MCP server URL"
                                            className={classes.url}
                                        >
                                            {settings.endpointUrl}
                                        </Code>
                                        <CopyButton
                                            timeout={1500}
                                            value={settings.endpointUrl}
                                        >
                                            {({ copied, copy }) => (
                                                <Tooltip
                                                    label={
                                                        copied
                                                            ? 'Copied'
                                                            : 'Copy'
                                                    }
                                                    withArrow
                                                >
                                                    <ActionIcon
                                                        aria-label="Copy MCP server URL"
                                                        onClick={copy}
                                                        variant="subtle"
                                                    >
                                                        {copied ? (
                                                            <IconCheck
                                                                aria-hidden="true"
                                                                size={16}
                                                            />
                                                        ) : (
                                                            <IconCopy
                                                                aria-hidden="true"
                                                                size={16}
                                                            />
                                                        )}
                                                    </ActionIcon>
                                                </Tooltip>
                                            )}
                                        </CopyButton>
                                    </Group>
                                    <Text c="dimmed" size="xs">
                                        Apps can list feeds and articles, read
                                        article text, mark articles read, add
                                        them to favorites or archive them, and
                                        subscribe or unsubscribe. You choose
                                        read-only or read and write access when
                                        you approve.
                                    </Text>
                                </Stack>
                            </section>
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <section aria-labelledby="mcp-clients-heading">
                                <ApplicationSectionHeader
                                    title={
                                        <span id="mcp-clients-heading">
                                            Connected apps
                                        </span>
                                    }
                                />
                                {settings.clients.length === 0 ? (
                                    <Text c="dimmed" size="sm">
                                        {settings.enabled
                                            ? 'No apps are connected.'
                                            : 'Turn on MCP access to connect an app.'}
                                    </Text>
                                ) : (
                                    <ul className={classes.rows}>
                                        {settings.clients.map((client) => (
                                            <ConnectedClientRow
                                                client={client}
                                                key={client.grantId}
                                                onDisconnect={(value) => {
                                                    disconnectMutation.reset();
                                                    setClientToDisconnect(
                                                        value,
                                                    );
                                                }}
                                            />
                                        ))}
                                    </ul>
                                )}
                            </section>
                        </ApplicationWorkSurface>
                    </>
                )}
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
