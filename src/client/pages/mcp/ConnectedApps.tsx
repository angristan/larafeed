import { Badge, Button, Group, Modal, Stack, Text } from '@mantine/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { McpConnectedClient, McpSettings } from '../../api/mcp';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDate } from '../../formatTime';
import { disconnectMcpClientMutationOptions } from '../../queries/mcp';
import classes from '../McpPage.module.css';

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
                    connected {formatDate(client.createdAt)}
                    {client.expiresAt === null
                        ? ''
                        : ` · expires ${formatDate(client.expiresAt)} unless used`}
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

/** The apps holding an MCP grant, each with a Disconnect button. */
export function ConnectedApps({
    settings,
}: {
    readonly settings: McpSettings;
}) {
    const queryClient = useQueryClient();
    const disconnectMutation = useMutation(
        disconnectMcpClientMutationOptions(queryClient),
    );
    const [clientToDisconnect, setClientToDisconnect] =
        useState<McpConnectedClient | null>(null);

    const confirmDisconnect = () => {
        if (clientToDisconnect === null) return;
        disconnectMutation.mutate(clientToDisconnect.grantId, {
            onSuccess: () => setClientToDisconnect(null),
        });
    };

    return (
        <>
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
                    <ErrorAlert
                        error={disconnectMutation.error}
                        title="Not disconnected"
                    />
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
            <section aria-labelledby="mcp-clients-heading">
                <ApplicationSectionHeader
                    title={<span id="mcp-clients-heading">Connected apps</span>}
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
                                    setClientToDisconnect(value);
                                }}
                            />
                        ))}
                    </ul>
                )}
            </section>
        </>
    );
}
