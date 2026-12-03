import { Button, Group, Modal, Stack, Text } from '@mantine/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import type { AppToken } from '../../api/appTokens';
import { ErrorAlert } from '../../components/ErrorAlert';
import { revokeAppTokenMutationOptions } from '../../queries/appTokens';

/** Asks before revoking a token; open while `token` is not null. */
export function RevokeTokenModal({
    token,
    onClose,
}: {
    readonly token: AppToken | null;
    readonly onClose: () => void;
}) {
    const queryClient = useQueryClient();
    const revokeMutation = useMutation(
        revokeAppTokenMutationOptions(queryClient, token?.id ?? 0),
    );

    const close = () => {
        if (!revokeMutation.isPending) {
            onClose();
            revokeMutation.reset();
        }
    };

    const confirmRevoke = () => {
        if (token === null) {
            return;
        }

        revokeMutation.mutate(undefined, { onSuccess: onClose });
    };

    return (
        <Modal
            centered
            closeOnClickOutside={!revokeMutation.isPending}
            closeOnEscape={!revokeMutation.isPending}
            onClose={close}
            opened={token !== null}
            title="Revoke app token?"
        >
            <Stack gap="md">
                <Text size="sm">
                    {token === null ? (
                        'This client will lose access immediately.'
                    ) : (
                        <>
                            <strong>{token.name}</strong> will stop working
                            immediately. This action cannot be undone.
                        </>
                    )}
                </Text>

                <ErrorAlert
                    error={revokeMutation.error}
                    title="Token was not revoked"
                />

                <Group justify="flex-end">
                    <Button
                        disabled={revokeMutation.isPending}
                        onClick={close}
                        variant="default"
                    >
                        Cancel
                    </Button>
                    <Button
                        color="red"
                        loading={revokeMutation.isPending}
                        onClick={confirmRevoke}
                        variant="filled"
                    >
                        Revoke token
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}
