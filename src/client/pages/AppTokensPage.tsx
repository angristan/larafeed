import {
    ActionIcon,
    Alert,
    Button,
    Checkbox,
    Code,
    CopyButton,
    Group,
    Loader,
    Modal,
    Stack,
    Table,
    Text,
    TextInput,
    Tooltip,
    VisuallyHidden,
} from '@mantine/core';
import type { AppTokenScope } from '@shared/schemas/auth';
import { IconCheck, IconCopy, IconKey, IconRefresh } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useCallback, useMemo, useState } from 'react';
import type { AppToken, CreatedAppToken } from '../api/appTokens';
import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import {
    appTokenListQueryOptions,
    createAppTokenMutationOptions,
    revokeAppTokenMutationOptions,
} from '../queries/appTokens';
import { authSessionQueryOptions } from '../queries/auth';
import classes from './AppTokensPage.module.css';

const dateFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
});
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});

const scopePresentation = {
    'google-reader': {
        label: 'Google Reader',
        description: 'Use this token with Google Reader-compatible clients.',
    },
    fever: {
        label: 'Fever',
        description: 'Use this token with Fever-compatible clients.',
    },
} as const satisfies Record<
    AppTokenScope,
    { readonly label: string; readonly description: string }
>;

function isAppTokenScope(value: string): value is AppTokenScope {
    return value === 'google-reader' || value === 'fever';
}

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
            title={dateTimeFormatter.format(new Date(timestamp))}
        >
            {dateFormatter.format(new Date(timestamp))}
        </time>
    );
}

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

function ConnectionDetails({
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

function AppTokenTable({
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

export function AppTokensPage() {
    const queryClient = useQueryClient();
    const tokensQuery = useQuery(appTokenListQueryOptions);
    const sessionQuery = useQuery(authSessionQueryOptions);
    const [name, setName] = useState('');
    const [nameTouched, setNameTouched] = useState(false);
    const [scopes, setScopes] = useState<readonly AppTokenScope[]>([]);
    const [scopesTouched, setScopesTouched] = useState(false);
    const [plaintextToken, setPlaintextToken] = useState<string | null>(null);
    const [tokenToRevoke, setTokenToRevoke] = useState<AppToken | null>(null);

    const revealCreatedToken = useCallback((created: CreatedAppToken) => {
        setPlaintextToken(created.plaintextToken);
    }, []);
    const createMutation = useMutation(
        createAppTokenMutationOptions(queryClient, revealCreatedToken),
    );
    const revokeMutation = useMutation(
        revokeAppTokenMutationOptions(queryClient, tokenToRevoke?.id ?? 0),
    );

    const normalizedName = name.trim();
    const nameError =
        normalizedName.length === 0
            ? 'Enter a name for this token.'
            : normalizedName.length > 100
              ? 'Use 100 characters or fewer.'
              : undefined;
    const scopesError =
        scopes.length === 0 ? 'Select at least one API.' : undefined;

    const username =
        sessionQuery.data?.authenticated === true
            ? sessionQuery.data.user.username
            : 'your exact Larafeed username';
    const apiOrigin =
        typeof window === 'undefined' ? '' : window.location.origin;

    const sortedTokens = useMemo(
        () =>
            [...(tokensQuery.data?.tokens ?? [])].sort(
                (left, right) => right.createdAt - left.createdAt,
            ),
        [tokensQuery.data?.tokens],
    );

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setNameTouched(true);
        setScopesTouched(true);

        if (nameError !== undefined || scopesError !== undefined) {
            return;
        }

        setPlaintextToken(null);
        createMutation.mutate(
            { name: normalizedName, scopes },
            {
                onSuccess: () => {
                    setName('');
                    setNameTouched(false);
                    setScopes([]);
                    setScopesTouched(false);
                },
            },
        );
    };

    const handleScopeChange = (values: string[]) => {
        setScopes(values.filter(isAppTokenScope));
        setScopesTouched(true);
        createMutation.reset();
    };

    const openRevokeConfirmation = (token: AppToken) => {
        revokeMutation.reset();
        setTokenToRevoke(token);
    };

    const closeRevokeConfirmation = () => {
        if (!revokeMutation.isPending) {
            setTokenToRevoke(null);
            revokeMutation.reset();
        }
    };

    const confirmRevoke = () => {
        if (tokenToRevoke === null) {
            return;
        }

        revokeMutation.mutate(undefined, {
            onSuccess: () => setTokenToRevoke(null),
        });
    };

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle="App tokens"
            settingsNavigation
        >
            <Modal
                centered
                closeOnClickOutside={!revokeMutation.isPending}
                closeOnEscape={!revokeMutation.isPending}
                onClose={closeRevokeConfirmation}
                opened={tokenToRevoke !== null}
                title="Revoke app token?"
            >
                <Stack gap="md">
                    <Text size="sm">
                        {tokenToRevoke === null ? (
                            'This client will lose access immediately.'
                        ) : (
                            <>
                                <strong>{tokenToRevoke.name}</strong> will stop
                                working immediately. This action cannot be
                                undone.
                            </>
                        )}
                    </Text>

                    {revokeMutation.isError && (
                        <Alert
                            color="red"
                            title="Token was not revoked"
                            role="alert"
                        >
                            {revokeMutation.error.message}
                        </Alert>
                    )}

                    <Group justify="flex-end">
                        <Button
                            disabled={revokeMutation.isPending}
                            onClick={closeRevokeConfirmation}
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

            <ApplicationSettingsContent
                description="Give compatible feed reader apps limited, revocable access without sharing your passkey."
                title="App tokens"
            >
                <ApplicationWorkSurface>
                    <section aria-labelledby="active-tokens-heading">
                        <ApplicationSectionHeader
                            actions={
                                tokensQuery.isFetching &&
                                !tokensQuery.isPending ? (
                                    <Group
                                        aria-live="polite"
                                        gap="xs"
                                        role="status"
                                    >
                                        <Loader size="xs" />
                                        <Text c="dimmed" size="xs">
                                            Updating…
                                        </Text>
                                    </Group>
                                ) : undefined
                            }
                            title={
                                <span id="active-tokens-heading">
                                    Active tokens
                                </span>
                            }
                        />

                        {tokensQuery.isPending && (
                            <Group aria-live="polite" gap="xs" role="status">
                                <Loader size="xs" />
                                <Text c="dimmed" size="sm">
                                    Loading app tokens…
                                </Text>
                            </Group>
                        )}

                        {tokensQuery.isError && (
                            <Alert
                                color="red"
                                title="App tokens are unavailable"
                                role="alert"
                            >
                                <Stack align="flex-start" gap="sm">
                                    <Text size="sm">
                                        {tokensQuery.error.message}
                                    </Text>
                                    <Button
                                        leftSection={
                                            <IconRefresh
                                                aria-hidden="true"
                                                size={16}
                                            />
                                        }
                                        onClick={() =>
                                            void tokensQuery.refetch()
                                        }
                                        size="xs"
                                        variant="default"
                                    >
                                        Retry
                                    </Button>
                                </Stack>
                            </Alert>
                        )}

                        {tokensQuery.data !== undefined && (
                            <AppTokenTable
                                tokens={sortedTokens}
                                onRevoke={openRevokeConfirmation}
                            />
                        )}
                    </section>
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <section aria-labelledby="create-token-heading">
                        <ApplicationSectionHeader
                            description="Use a separate token for each client so you can revoke access independently."
                            title={
                                <span id="create-token-heading">
                                    Create an app token
                                </span>
                            }
                        />
                        <form autoComplete="off" onSubmit={handleSubmit}>
                            <Stack gap="md">
                                <TextInput
                                    disabled={createMutation.isPending}
                                    error={nameTouched ? nameError : undefined}
                                    label="Token name"
                                    maxLength={100}
                                    onBlur={() => setNameTouched(true)}
                                    onChange={(event) => {
                                        setName(event.currentTarget.value);
                                        createMutation.reset();
                                    }}
                                    placeholder="Phone reader"
                                    required
                                    value={name}
                                />

                                <Checkbox.Group
                                    error={
                                        scopesTouched ? scopesError : undefined
                                    }
                                    label="Allowed APIs"
                                    onChange={handleScopeChange}
                                    required
                                    value={[...scopes]}
                                >
                                    <Stack gap="sm" mt="xs">
                                        {(
                                            Object.entries(
                                                scopePresentation,
                                            ) as [
                                                AppTokenScope,
                                                (typeof scopePresentation)[AppTokenScope],
                                            ][]
                                        ).map(([scope, presentation]) => (
                                            <Checkbox
                                                description={
                                                    presentation.description
                                                }
                                                disabled={
                                                    createMutation.isPending
                                                }
                                                key={scope}
                                                label={presentation.label}
                                                value={scope}
                                            />
                                        ))}
                                    </Stack>
                                </Checkbox.Group>

                                {createMutation.isError && (
                                    <Alert
                                        color="red"
                                        title="Token could not be created"
                                        role="alert"
                                    >
                                        {createMutation.error.message}
                                    </Alert>
                                )}

                                <Group mt="xs">
                                    <Button
                                        disabled={
                                            nameError !== undefined ||
                                            scopesError !== undefined
                                        }
                                        leftSection={
                                            <IconKey
                                                aria-hidden="true"
                                                size={16}
                                            />
                                        }
                                        loading={createMutation.isPending}
                                        type="submit"
                                        variant="filled"
                                    >
                                        Create token
                                    </Button>
                                </Group>

                                {plaintextToken !== null && (
                                    <Alert
                                        color="gray"
                                        title="Copy this token now"
                                        role="status"
                                    >
                                        <Stack gap="sm">
                                            <Text size="sm">
                                                Larafeed shows it only once. It
                                                cannot be recovered after you
                                                dismiss this message or leave
                                                this page.
                                            </Text>
                                            <Code
                                                block
                                                aria-label="New app token"
                                                className={classes.secret}
                                            >
                                                {plaintextToken}
                                            </Code>
                                            <Group gap="xs">
                                                <CopyButton
                                                    value={plaintextToken}
                                                >
                                                    {({ copied, copy }) => (
                                                        <Button
                                                            leftSection={
                                                                copied ? (
                                                                    <IconCheck
                                                                        aria-hidden="true"
                                                                        size={
                                                                            16
                                                                        }
                                                                    />
                                                                ) : (
                                                                    <IconCopy
                                                                        aria-hidden="true"
                                                                        size={
                                                                            16
                                                                        }
                                                                    />
                                                                )
                                                            }
                                                            onClick={copy}
                                                            size="xs"
                                                            variant="default"
                                                        >
                                                            {copied
                                                                ? 'Copied'
                                                                : 'Copy token'}
                                                        </Button>
                                                    )}
                                                </CopyButton>
                                                <Button
                                                    onClick={() =>
                                                        setPlaintextToken(null)
                                                    }
                                                    size="xs"
                                                    variant="subtle"
                                                >
                                                    I saved it
                                                </Button>
                                            </Group>
                                        </Stack>
                                    </Alert>
                                )}
                            </Stack>
                        </form>
                    </section>
                </ApplicationWorkSurface>

                <ApplicationWorkSurface>
                    <section aria-labelledby="connection-details-heading">
                        <ApplicationSectionHeader
                            description="Enter these details in your reader app. Do not use your passkey."
                            title={
                                <span id="connection-details-heading">
                                    Connect a reader app
                                </span>
                            }
                        />
                        <ConnectionDetails
                            apiOrigin={apiOrigin}
                            username={username}
                        />
                    </section>
                </ApplicationWorkSurface>
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
