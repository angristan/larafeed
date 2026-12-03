import { Table } from '@mantine/core';

import type { AdminOverview } from '../../api/account';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { formatDateTime } from '../../formatTime';
import classes from '../AdminUsersPage.module.css';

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

export function SecurityEventsSection({
    events,
}: {
    readonly events: AdminOverview['securityEvents'];
}) {
    return (
        <section aria-labelledby="events-heading">
            <ApplicationSectionHeader
                description="The latest account and authentication events."
                title={<span id="events-heading">Recent security events</span>}
            />
            <Table.ScrollContainer minWidth={520}>
                <Table className={classes.table} verticalSpacing={6}>
                    <Table.Thead>
                        <Table.Tr>
                            <Table.Th>Time</Table.Th>
                            <Table.Th>Event</Table.Th>
                            <Table.Th className={classes.number}>
                                User ID
                            </Table.Th>
                            <Table.Th className={classes.number}>
                                Actor ID
                            </Table.Th>
                        </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                        {events.map((event) => (
                            <Table.Tr key={event.id}>
                                <Table.Td className={classes.time}>
                                    {formatDateTime(event.createdAt)}
                                </Table.Td>
                                <Table.Td>
                                    {eventLabels[event.kind] ?? event.kind}
                                </Table.Td>
                                <Table.Td className={classes.number}>
                                    {event.userId ?? '—'}
                                </Table.Td>
                                <Table.Td className={classes.number}>
                                    {event.actorUserId ?? '—'}
                                </Table.Td>
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
            </Table.ScrollContainer>
        </section>
    );
}
