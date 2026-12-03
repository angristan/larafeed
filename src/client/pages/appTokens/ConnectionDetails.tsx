import { ActionIcon, CopyButton, Stack, Text, Tooltip } from '@mantine/core';
import { IconCheck, IconCopy } from '@tabler/icons-react';
import { useQuery } from '@tanstack/react-query';

import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { authSessionQueryOptions } from '../../queries/auth';
import classes from '../AppTokensPage.module.css';

function CopyValue({
    label,
    value,
}: {
    readonly label: string;
    readonly value: string;
}) {
    return (
        <span className={classes.copyValue}>
            <code className={classes.machineValue}>{value}</code>
            <CopyButton timeout={1500} value={value}>
                {({ copied, copy }) => (
                    <Tooltip label={copied ? 'Copied' : 'Copy'} withArrow>
                        <ActionIcon
                            aria-label={`Copy ${label}`}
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

function ConnectionFields({
    apiOrigin,
    username,
}: {
    readonly apiOrigin: string;
    readonly username: string;
}) {
    return (
        <Stack gap="sm">
            <dl className={classes.details}>
                <dt>Google Reader endpoint</dt>
                <dd>
                    <CopyValue
                        label="Google Reader endpoint"
                        value={`${apiOrigin}/api/reader`}
                    />
                </dd>
                <dt>Fever endpoint</dt>
                <dd>
                    <CopyValue
                        label="Fever endpoint"
                        value={`${apiOrigin}/api/fever/`}
                    />
                </dd>
                <dt>Username</dt>
                <dd>
                    <CopyValue label="username" value={username} />
                </dd>
                <dt>Password</dt>
                <dd>Paste the app token you created.</dd>
            </dl>
            <Text c="dimmed" size="xs">
                Fever clients derive their API key from the username and token.
                Do not hash the token yourself.
            </Text>
        </Stack>
    );
}

/** The endpoints and username a reader app needs. */
export function ConnectionDetails() {
    const sessionQuery = useQuery(authSessionQueryOptions);
    const username =
        sessionQuery.data?.authenticated === true
            ? sessionQuery.data.user.username
            : 'your exact Larafeed username';
    const apiOrigin =
        typeof window === 'undefined' ? '' : window.location.origin;

    return (
        <section aria-labelledby="connection-details-heading">
            <ApplicationSectionHeader
                description="Enter these details in your reader app. Do not use your passkey."
                title={
                    <span id="connection-details-heading">
                        Connect a reader app
                    </span>
                }
            />
            <ConnectionFields apiOrigin={apiOrigin} username={username} />
        </section>
    );
}
