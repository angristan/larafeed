import {
    ActionIcon,
    Alert,
    Badge,
    Button,
    Checkbox,
    CopyButton,
    Group,
    Skeleton,
    Stack,
    Table,
    Text,
    TextInput,
    Tooltip,
    VisuallyHidden,
} from '@mantine/core';
import {
    IconCheck,
    IconCopy,
    IconRefresh,
    IconUserPlus,
} from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';

import type { ManagedAccessLink, ManagedUser } from '../api/account';
import {
    ApplicationContent,
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import {
    adminOverviewQueryOptions,
    createEnrollmentLinkMutationOptions,
    createRecoveryLinkMutationOptions,
    revokeAccessLinkMutationOptions,
    setUserDisabledMutationOptions,
} from '../queries/account';
import classes from './AdminUsersPage.module.css';

const dateTime = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});
const eventLabels: Record<string, string> = {
    'authentication.succeeded': 'Signed in',
    'passkey.registered': 'Passkey added',
    'passkey.deleted': 'Passkey deleted',
    'recovery.completed': 'Recovery completed',
    'session.revoked': 'Signed out',
    'access.enrollment_created': 'Enrollment link created',
    'access.recovery_created': 'Recovery link created',
    'access.revoked': 'Access link revoked',
    'app_token.created': 'Reader app token created',
    'app_token.revoked': 'Reader app token revoked',
    'account.profile.updated': 'Profile updated',
    'account.reader.wiped': 'Reader data cleared',
    'account.deleted': 'Account deleted',
    'account.disabled': 'Account disabled',
    'account.reactivated': 'Account reactivated',
};

function ErrorAlert({
    error,
    title,
}: {
    readonly error: Error | null;
    readonly title: string;
}) {
    return error === null ? null : (
        <Alert color="red" role="alert" title={title}>
            {error.message}
        </Alert>
    );
}
function linkStatus(
    link: ManagedAccessLink,
    now = Date.now(),
): { label: string; active: boolean } {
    if (link.consumedAt !== null) return { label: 'Used', active: false };
    if (link.revokedAt !== null) return { label: 'Revoked', active: false };
    if (link.expiresAt <= now) return { label: 'Expired', active: false };
    return { label: 'Active', active: true };
}

function CopyLink({
    label,
    url,
}: {
    readonly label: string;
    readonly url: string;
}) {
    return (
        <span className={classes.copyLink}>
            <code className={classes.machineValue}>{url}</code>
            <CopyButton timeout={1500} value={url}>
                {({ copied, copy }) => (
                    <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow>
                        <ActionIcon
                            aria-label={label}
                            onClick={copy}
                            size="sm"
                            variant="subtle"
                        >
                            {copied ? (
                                <IconCheck aria-hidden="true" size={14} />
                            ) : (
                                <IconCopy aria-hidden="true" size={14} />
                            )}
                        </ActionIcon>
                    </Tooltip>
                )}
            </CopyButton>
        </span>
    );
}

function EnrollmentForm() {
    const queryClient = useQueryClient();
    const mutation = useMutation(
        createEnrollmentLinkMutationOptions(queryClient),
    );
    const [username, setUsername] = useState('');
    const [email, setEmail] = useState('');
    const [displayName, setDisplayName] = useState('');
    const [isAdmin, setIsAdmin] = useState(false);
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        mutation.mutate({
            username: username.trim(),
            email: email.trim(),
            displayName: displayName.trim(),
            isAdmin,
        });
    };
    return (
        <section aria-labelledby="invite-heading">
            <ApplicationSectionHeader
                description="Create a short-lived, one-time passkey enrollment link. Send it through a trusted channel."
                title={<span id="invite-heading">Invite a user</span>}
            />
            <form onSubmit={submit}>
                <Stack className={classes.form} gap="md">
                    <TextInput
                        label="Username"
                        maxLength={100}
                        onChange={(event) => {
                            setUsername(event.currentTarget.value);
                            mutation.reset();
                        }}
                        required
                        value={username}
                    />
                    <TextInput
                        label="Display name"
                        maxLength={200}
                        onChange={(event) => {
                            setDisplayName(event.currentTarget.value);
                            mutation.reset();
                        }}
                        required
                        value={displayName}
                    />
                    <TextInput
                        label="Email"
                        maxLength={320}
                        onChange={(event) => {
                            setEmail(event.currentTarget.value);
                            mutation.reset();
                        }}
                        required
                        type="email"
                        value={email}
                    />
                    <Checkbox
                        checked={isAdmin}
                        label="Administrator account"
                        onChange={(event) => {
                            setIsAdmin(event.currentTarget.checked);
                            mutation.reset();
                        }}
                    />
                    <ErrorAlert
                        error={mutation.error}
                        title="Enrollment link was not created"
                    />
                    <Group mt="xs">
                        <Button
                            leftSection={
                                <IconUserPlus aria-hidden="true" size={16} />
                            }
                            loading={mutation.isPending}
                            type="submit"
                            variant="filled"
                        >
                            Create enrollment link
                        </Button>
                    </Group>
                    {mutation.data !== undefined && (
                        <Alert color="gray" title="Copy this link now">
                            <Stack gap={4}>
                                <CopyLink
                                    label="Copy enrollment link"
                                    url={mutation.data.url}
                                />
                                <Text c="dimmed" size="xs">
                                    Expires{' '}
                                    {dateTime.format(
                                        new Date(mutation.data.expiresAt),
                                    )}
                                    . It is shown only once.
                                </Text>
                            </Stack>
                        </Alert>
                    )}
                </Stack>
            </form>
        </section>
    );
}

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

export function AdminUsersPage() {
    const overview = useQuery(adminOverviewQueryOptions);
    const queryClient = useQueryClient();
    const revoke = useMutation(revokeAccessLinkMutationOptions(queryClient));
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
                                    <Text size="sm">
                                        {overview.error.message}
                                    </Text>
                                    <Button
                                        leftSection={
                                            <IconRefresh
                                                aria-hidden="true"
                                                size={15}
                                            />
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
                                <Table
                                    className={classes.table}
                                    verticalSpacing={8}
                                >
                                    <Table.Thead>
                                        <Table.Tr>
                                            <Table.Th>User</Table.Th>
                                            <Table.Th
                                                className={classes.number}
                                            >
                                                Passkeys
                                            </Table.Th>
                                            <Table.Th
                                                className={classes.number}
                                            >
                                                Feeds
                                            </Table.Th>
                                            <Table.Th>
                                                <VisuallyHidden>
                                                    Actions
                                                </VisuallyHidden>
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
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <EnrollmentForm />
                </ApplicationWorkSurface>

                {overview.data !== undefined && (
                    <>
                        <ApplicationWorkSurface>
                            <section aria-labelledby="links-heading">
                                <ApplicationSectionHeader
                                    description="Recent enrollment and recovery links. A link's secret is shown only once, when it is created."
                                    title={
                                        <span id="links-heading">
                                            Access links
                                        </span>
                                    }
                                />
                                <ErrorAlert
                                    error={revoke.error}
                                    title="Link was not revoked"
                                />
                                {overview.data.accessLinks.length === 0 ? (
                                    <Text c="dimmed" size="sm">
                                        No access links yet.
                                    </Text>
                                ) : (
                                    <Table.ScrollContainer minWidth={560}>
                                        <Table
                                            className={classes.table}
                                            verticalSpacing={8}
                                        >
                                            <Table.Thead>
                                                <Table.Tr>
                                                    <Table.Th>User</Table.Th>
                                                    <Table.Th>Purpose</Table.Th>
                                                    <Table.Th>Status</Table.Th>
                                                    <Table.Th>Expires</Table.Th>
                                                    <Table.Th>
                                                        <VisuallyHidden>
                                                            Actions
                                                        </VisuallyHidden>
                                                    </Table.Th>
                                                </Table.Tr>
                                            </Table.Thead>
                                            <Table.Tbody>
                                                {overview.data.accessLinks.map(
                                                    (link) => (
                                                        <AccessLinkRow
                                                            key={link.id}
                                                            link={link}
                                                            onRevoke={() =>
                                                                revoke.mutate({
                                                                    linkId: link.id,
                                                                })
                                                            }
                                                            revoking={
                                                                revoke.isPending &&
                                                                revoke.variables
                                                                    ?.linkId ===
                                                                    link.id
                                                            }
                                                        />
                                                    ),
                                                )}
                                            </Table.Tbody>
                                        </Table>
                                    </Table.ScrollContainer>
                                )}
                            </section>
                        </ApplicationWorkSurface>

                        <ApplicationWorkSurface>
                            <section aria-labelledby="events-heading">
                                <ApplicationSectionHeader
                                    description="The latest account and authentication events."
                                    title={
                                        <span id="events-heading">
                                            Recent security events
                                        </span>
                                    }
                                />
                                <Table.ScrollContainer minWidth={520}>
                                    <Table
                                        className={classes.table}
                                        verticalSpacing={6}
                                    >
                                        <Table.Thead>
                                            <Table.Tr>
                                                <Table.Th>Time</Table.Th>
                                                <Table.Th>Event</Table.Th>
                                                <Table.Th
                                                    className={classes.number}
                                                >
                                                    User ID
                                                </Table.Th>
                                                <Table.Th
                                                    className={classes.number}
                                                >
                                                    Actor ID
                                                </Table.Th>
                                            </Table.Tr>
                                        </Table.Thead>
                                        <Table.Tbody>
                                            {overview.data.securityEvents.map(
                                                (event) => (
                                                    <Table.Tr key={event.id}>
                                                        <Table.Td
                                                            className={
                                                                classes.time
                                                            }
                                                        >
                                                            {dateTime.format(
                                                                new Date(
                                                                    event.createdAt,
                                                                ),
                                                            )}
                                                        </Table.Td>
                                                        <Table.Td>
                                                            {eventLabels[
                                                                event.kind
                                                            ] ?? event.kind}
                                                        </Table.Td>
                                                        <Table.Td
                                                            className={
                                                                classes.number
                                                            }
                                                        >
                                                            {event.userId ??
                                                                '—'}
                                                        </Table.Td>
                                                        <Table.Td
                                                            className={
                                                                classes.number
                                                            }
                                                        >
                                                            {event.actorUserId ??
                                                                '—'}
                                                        </Table.Td>
                                                    </Table.Tr>
                                                ),
                                            )}
                                        </Table.Tbody>
                                    </Table>
                                </Table.ScrollContainer>
                            </section>
                        </ApplicationWorkSurface>
                    </>
                )}
            </ApplicationContent>
        </ApplicationPage>
    );
}

function AccessLinkRow({
    link,
    onRevoke,
    revoking,
}: {
    readonly link: ManagedAccessLink;
    readonly onRevoke: () => void;
    readonly revoking: boolean;
}) {
    const status = linkStatus(link);
    return (
        <Table.Tr>
            <Table.Td>@{link.username}</Table.Td>
            <Table.Td>
                {link.purpose === 'enrollment' ? 'Enrollment' : 'Recovery'}
            </Table.Td>
            <Table.Td>
                <Text
                    c={status.active ? undefined : 'dimmed'}
                    fw={status.active ? 600 : undefined}
                    size="sm"
                >
                    {status.label}
                </Text>
            </Table.Td>
            <Table.Td className={classes.time}>
                {dateTime.format(new Date(link.expiresAt))}
            </Table.Td>
            <Table.Td ta="right">
                {status.active && (
                    <Button
                        color="red"
                        loading={revoking}
                        onClick={onRevoke}
                        size="compact-sm"
                        variant="subtle"
                    >
                        Revoke
                    </Button>
                )}
            </Table.Td>
        </Table.Tr>
    );
}
