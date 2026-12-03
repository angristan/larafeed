import { Button, Table, Text, VisuallyHidden } from '@mantine/core';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import type { AdminOverview, ManagedAccessLink } from '../../api/account';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../formatTime';
import { revokeAccessLinkMutationOptions } from '../../queries/account';
import classes from '../AdminUsersPage.module.css';

function linkStatus(
    link: ManagedAccessLink,
    now = Date.now(),
): { label: string; active: boolean } {
    if (link.consumedAt !== null) return { label: 'Used', active: false };
    if (link.revokedAt !== null) return { label: 'Revoked', active: false };
    if (link.expiresAt <= now) return { label: 'Expired', active: false };
    return { label: 'Active', active: true };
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
                {formatDateTime(link.expiresAt)}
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

/** Recent enrollment and recovery links, with Revoke for active ones. */
export function AccessLinksSection({
    accessLinks,
}: {
    readonly accessLinks: AdminOverview['accessLinks'];
}) {
    const queryClient = useQueryClient();
    const revoke = useMutation(revokeAccessLinkMutationOptions(queryClient));

    return (
        <section aria-labelledby="links-heading">
            <ApplicationSectionHeader
                description="Recent enrollment and recovery links. A link's secret is shown only once, when it is created."
                title={<span id="links-heading">Access links</span>}
            />
            <ErrorAlert error={revoke.error} title="Link was not revoked" />
            {accessLinks.length === 0 ? (
                <Text c="dimmed" size="sm">
                    No access links yet.
                </Text>
            ) : (
                <Table.ScrollContainer minWidth={560}>
                    <Table className={classes.table} verticalSpacing={8}>
                        <Table.Thead>
                            <Table.Tr>
                                <Table.Th>User</Table.Th>
                                <Table.Th>Purpose</Table.Th>
                                <Table.Th>Status</Table.Th>
                                <Table.Th>Expires</Table.Th>
                                <Table.Th>
                                    <VisuallyHidden>Actions</VisuallyHidden>
                                </Table.Th>
                            </Table.Tr>
                        </Table.Thead>
                        <Table.Tbody>
                            {accessLinks.map((link) => (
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
                                        revoke.variables?.linkId === link.id
                                    }
                                />
                            ))}
                        </Table.Tbody>
                    </Table>
                </Table.ScrollContainer>
            )}
        </section>
    );
}
