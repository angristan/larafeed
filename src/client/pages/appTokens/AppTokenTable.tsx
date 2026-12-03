import { Button, Table, Text, VisuallyHidden } from '@mantine/core';

import type { AppToken } from '../../api/appTokens';
import { formatDate, formatDateTime } from '../../formatTime';
import classes from '../AppTokensPage.module.css';
import { scopePresentation } from './scopes';

function TokenDate({ timestamp }: { readonly timestamp: number | null }) {
    if (timestamp === null) {
        return (
            <Text c="dimmed" size="sm" span>
                Never
            </Text>
        );
    }
    return (
        <time
            dateTime={new Date(timestamp).toISOString()}
            title={formatDateTime(timestamp)}
        >
            {formatDate(timestamp)}
        </time>
    );
}

export function AppTokenTable({
    tokens,
    onRevoke,
}: {
    readonly tokens: readonly AppToken[];
    readonly onRevoke: (token: AppToken) => void;
}) {
    if (tokens.length === 0) {
        return (
            <Text c="dimmed" size="sm">
                No app tokens yet. Create one for each reader app you connect.
            </Text>
        );
    }

    return (
        <Table.ScrollContainer minWidth={600}>
            <Table className={classes.table} verticalSpacing={8}>
                <Table.Thead>
                    <Table.Tr>
                        <Table.Th>Token</Table.Th>
                        <Table.Th>Allowed APIs</Table.Th>
                        <Table.Th>Created</Table.Th>
                        <Table.Th>Last used</Table.Th>
                        <Table.Th>Expires</Table.Th>
                        <Table.Th>
                            <VisuallyHidden>Actions</VisuallyHidden>
                        </Table.Th>
                    </Table.Tr>
                </Table.Thead>
                <Table.Tbody>
                    {tokens.map((token) => (
                        <Table.Tr key={token.id}>
                            <Table.Td>
                                <Text fw={600} size="sm">
                                    {token.name}
                                </Text>
                                <code className={classes.prefix}>
                                    {token.prefix}…
                                </code>
                            </Table.Td>
                            <Table.Td>
                                {token.scopes
                                    .map(
                                        (scope) =>
                                            scopePresentation[scope].label,
                                    )
                                    .join(', ')}
                            </Table.Td>
                            <Table.Td>
                                <TokenDate timestamp={token.createdAt} />
                            </Table.Td>
                            <Table.Td>
                                <TokenDate timestamp={token.lastUsedAt} />
                            </Table.Td>
                            <Table.Td>
                                <TokenDate timestamp={token.expiresAt} />
                            </Table.Td>
                            <Table.Td ta="right">
                                <Button
                                    aria-label={`Revoke ${token.name}`}
                                    color="red"
                                    onClick={() => onRevoke(token)}
                                    size="compact-sm"
                                    variant="subtle"
                                >
                                    Revoke
                                </Button>
                            </Table.Td>
                        </Table.Tr>
                    ))}
                </Table.Tbody>
            </Table>
        </Table.ScrollContainer>
    );
}
