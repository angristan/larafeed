import {
    Alert,
    Button,
    Group,
    Modal,
    Stack,
    Switch,
    Text,
} from '@mantine/core';
import { IconArrowRight } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import type { McpSettings } from '../../api/mcp';
import { ErrorAlert } from '../../components/ErrorAlert';
import { updateMcpSettingsMutationOptions } from '../../queries/mcp';

/**
 * The MCP on/off switch. Turning MCP off disconnects every client, so it
 * asks first when there is anything to lose.
 */
export function McpAccessToggle({
    settings,
    returnTo,
}: {
    readonly settings: McpSettings;
    // The authorization page to go back to once MCP is on, if it sent the
    // user here.
    readonly returnTo: string | null;
}) {
    const queryClient = useQueryClient();
    const updateMutation = useMutation(
        updateMcpSettingsMutationOptions(queryClient),
    );
    const [confirmingDisable, setConfirmingDisable] = useState(false);

    const handleToggle = (enabled: boolean) => {
        updateMutation.reset();
        if (!enabled && settings.clients.length > 0) {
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

    return (
        <>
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
                        All {settings.clients.length} connected apps lose access
                        immediately. Turning MCP on again does not reconnect
                        them.
                    </Text>
                    <ErrorAlert
                        error={updateMutation.error}
                        title="Not changed"
                    />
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
            <Stack gap="md">
                <Switch
                    checked={settings.enabled}
                    description="Off by default. While off, apps cannot connect and existing connections stop working."
                    disabled={updateMutation.isPending}
                    label="Allow MCP access"
                    onChange={(event) =>
                        handleToggle(event.currentTarget.checked)
                    }
                />
                {/* While the confirmation is open, it shows the error. */}
                <ErrorAlert
                    error={confirmingDisable ? null : updateMutation.error}
                    title="Not changed"
                />
                {settings.enabled && returnTo !== null && (
                    <Alert color="gray" title="Finish connecting your app">
                        <Stack align="flex-start" gap="sm">
                            <Text size="sm">
                                MCP access is on. Continue to review what the
                                app can do.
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
        </>
    );
}
