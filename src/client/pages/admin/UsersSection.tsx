import {
    Alert,
    Badge,
    Button,
    Group,
    Skeleton,
    Stack,
    Table,
    Text,
    VisuallyHidden,
} from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';
import {
    type UseQueryResult,
    useMutation,
    useQueryClient,
} from '@tanstack/react-query';

import type { AdminOverview, ManagedUser } from '../../api/account';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import {
    createRecoveryLinkMutationOptions,
    setUserDisabledMutationOptions,
} from '../../queries/account';
import classes from '../AdminUsersPage.module.css';
import { CopyLink } from './CopyLink';

function UserRow({
    user,
    currentUserId,
}: {
    readonly user: ManagedUser;
    readonly currentUserId: number;
}) {
    const queryClient = useQueryClient();
    const stateMutation = useMutation(
        setUserDisabledMutationOptions(queryClient),
    );
    const recovery = useMutation(
        createRecoveryLinkMutationOptions(queryClient),
    );
    const disabled = user.disabledAt !== null;
    return (
        <Table.Tr>
            <Table.Td>
                <Stack gap={2}>
                    <Group gap="xs">
                        <Text fw={600} size="sm">
                            {user.displayName}
                        </Text>
                        {user.isAdmin && (
                            <Badge color="gray" size="sm">
                                Admin
                            </Badge>
                        )}
                        {disabled && (
                            <Badge color="red" size="sm">
                                Disabled
                            </Badge>
                        )}
                    </Group>
                    <Text c="dimmed" size="xs">
                        @{user.username} · {user.email}
                    </Text>
                    {recovery.data !== undefined && (
                        <Stack gap={0} mt={4}>
                            <Text c="dimmed" size="xs">
                                Recovery link, shown once:
                            </Text>
                            <CopyLink
                                label="Copy recovery link"
                                url={recovery.data.url}
                            />
                        </Stack>
                    )}
                    <ErrorAlert
                        error={recovery.error ?? stateMutation.error}
                        title="User action failed"
                    />
                </Stack>
            </Table.Td>
            <Table.Td className={classes.number}>{user.passkeyCount}</Table.Td>
            <Table.Td className={classes.number}>
                {user.subscriptionCount}
            </Table.Td>
            <Table.Td>
                <Group gap={4} justify="flex-end" wrap="nowrap">
                    <Button
                        loading={recovery.isPending}
                        onClick={() => recovery.mutate({ userId: user.id })}
                        size="compact-sm"
                        variant="subtle"
                    >
                        Recovery link
                    </Button>
                    <Button
                        color={disabled ? undefined : 'red'}
                        disabled={user.id === currentUserId}
                        loading={stateMutation.isPending}
                        onClick={() =>
                            stateMutation.mutate({
                                userId: user.id,
                                disabled: !disabled,
                            })
                        }
                        size="compact-sm"
                        variant="subtle"
                    >
                        {disabled ? 'Reactivate' : 'Disable'}
                    </Button>
                </Group>
            </Table.Td>
        </Table.Tr>
    );
}

/** All accounts, with recovery links and disable/reactivate per user. */
export function UsersSection({
    overview,
    currentUserId,
}: {
    readonly overview: UseQueryResult<AdminOverview>;
    readonly currentUserId: number;
}) {
    return (
        <section aria-labelledby="users-heading">
            <ApplicationSectionHeader
                description="Disabling an account revokes its sessions and outstanding links. The final active administrator is protected."
                title={<span id="users-heading">Users</span>}
            />
            {overview.isPending ? (
                <Skeleton height={160} />
            ) : overview.isError ? (
                <Alert
                    color="red"
                    role="alert"
                    title="Administration unavailable"
                >
                    <Stack align="flex-start" gap="sm">
                        <Text size="sm">{overview.error.message}</Text>
                        <Button
                            leftSection={
                                <IconRefresh aria-hidden="true" size={15} />
                            }
                            onClick={() => void overview.refetch()}
                            size="xs"
                            variant="default"
                        >
                            Retry
                        </Button>
                    </Stack>
                </Alert>
            ) : (
                <Table.ScrollContainer minWidth={640}>
                    <Table className={classes.table} verticalSpacing={8}>
                        <Table.Thead>
                            <Table.Tr>
                                <Table.Th>User</Table.Th>
                                <Table.Th className={classes.number}>
                                    Passkeys
                                </Table.Th>
                                <Table.Th className={classes.number}>
                                    Feeds
                                </Table.Th>
                                <Table.Th>
                                    <VisuallyHidden>Actions</VisuallyHidden>
                                </Table.Th>
                            </Table.Tr>
                        </Table.Thead>
                        <Table.Tbody>
                            {overview.data.users.map((user) => (
                                <UserRow
                                    currentUserId={currentUserId}
                                    key={user.id}
                                    user={user}
                                />
                            ))}
                        </Table.Tbody>
                    </Table>
                </Table.ScrollContainer>
            )}
        </section>
    );
}
