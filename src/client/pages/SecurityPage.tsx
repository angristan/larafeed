import {
    Alert,
    Badge,
    Button,
    Group,
    Modal,
    Skeleton,
    Stack,
    Text,
    TextInput,
} from '@mantine/core';
import { IconCheck, IconPlus } from '@tabler/icons-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Effect } from 'effect';
import { type FormEvent, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';

import { deleteAccount, wipeAccount } from '../api/account';
import {
    deletePasskey,
    getAuthenticationOptions,
    getPasskeyRegistrationOptions,
    type PasskeyRecord,
    readCsrfToken,
    verifyAuthentication,
    verifyPasskeyRegistration,
} from '../api/auth';
import {
    AUTH_TURNSTILE_ACTIONS,
    requestAuthentication,
    requestRegistration,
    supportsPasskeys,
} from '../auth/ceremony';
import {
    ApplicationPage,
    ApplicationSectionHeader,
    ApplicationSettingsContent,
    ApplicationWorkSurface,
} from '../components/ApplicationPage';
import {
    executeTurnstile,
    Turnstile,
    type TurnstileHandle,
} from '../components/Turnstile';
import {
    accountKeys,
    accountQueryOptions,
    passkeysQueryOptions,
    requireAccountCsrf,
    updateAccountMutationOptions,
} from '../queries/account';
import {
    authConfigQueryOptions,
    clearAuthenticatedCache,
} from '../queries/auth';
import classes from './SecurityPage.module.css';

const dateTime = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const DISPLAY_NAME_ERROR = 'Display name must be between 1 and 255 characters';
const EMAIL_ERROR = 'Enter a valid email address';
const EMAIL_CONFLICT_ERROR = 'Email address is already in use';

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

function ProfileSection() {
    const queryClient = useQueryClient();
    const profile = useQuery(accountQueryOptions);
    const mutation = useMutation(updateAccountMutationOptions(queryClient));
    const [displayName, setDisplayName] = useState<string | null>(null);
    const [email, setEmail] = useState<string | null>(null);
    const [displayNameTouched, setDisplayNameTouched] = useState(false);
    const [emailTouched, setEmailTouched] = useState(false);
    const displayNameInput = useRef<HTMLInputElement>(null);
    const emailInput = useRef<HTMLInputElement>(null);

    const currentDisplayName = displayName ?? profile.data?.displayName ?? '';
    const currentEmail = email ?? profile.data?.email ?? '';
    const normalizedDisplayName = currentDisplayName.trim();
    const normalizedEmail = currentEmail.trim();
    const displayNameError =
        normalizedDisplayName.length < 1 || normalizedDisplayName.length > 255
            ? DISPLAY_NAME_ERROR
            : undefined;
    const emailError =
        normalizedEmail.length > 320 || !EMAIL_PATTERN.test(normalizedEmail)
            ? EMAIL_ERROR
            : undefined;
    const serverDisplayNameError =
        mutation.error?.message === DISPLAY_NAME_ERROR
            ? DISPLAY_NAME_ERROR
            : undefined;
    const serverEmailError =
        mutation.error?.message === EMAIL_ERROR
            ? EMAIL_ERROR
            : mutation.error?.message === EMAIL_CONFLICT_ERROR
              ? EMAIL_CONFLICT_ERROR
              : undefined;
    const hasFieldServerError =
        serverDisplayNameError !== undefined || serverEmailError !== undefined;
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setDisplayNameTouched(true);
        setEmailTouched(true);
        if (displayNameError !== undefined) {
            displayNameInput.current?.focus();
            return;
        }
        if (emailError !== undefined) {
            emailInput.current?.focus();
            return;
        }
        mutation.mutate(
            {
                displayName: normalizedDisplayName,
                email: normalizedEmail,
            },
            {
                onSuccess: () => {
                    setDisplayName(null);
                    setEmail(null);
                    setDisplayNameTouched(false);
                    setEmailTouched(false);
                },
                onError: (error) => {
                    if (error.message === DISPLAY_NAME_ERROR) {
                        displayNameInput.current?.focus();
                    } else if (
                        error.message === EMAIL_ERROR ||
                        error.message === EMAIL_CONFLICT_ERROR
                    ) {
                        emailInput.current?.focus();
                    }
                },
            },
        );
    };

    return (
        <div id="profile">
            {profile.isPending ? (
                <Stack gap="sm" maw="28rem">
                    <Skeleton height={62} />
                    <Skeleton height={62} />
                </Stack>
            ) : profile.isError ? (
                <ErrorAlert error={profile.error} title="Profile unavailable" />
            ) : (
                <form onSubmit={submit}>
                    <Stack gap="md">
                        <TextInput
                            label="Username"
                            disabled
                            value={profile.data.username}
                        />
                        <TextInput
                            error={
                                serverDisplayNameError ??
                                (displayNameTouched
                                    ? displayNameError
                                    : undefined)
                            }
                            label="Display name"
                            maxLength={255}
                            onBlur={() => setDisplayNameTouched(true)}
                            onChange={(event) => {
                                setDisplayName(event.currentTarget.value);
                                mutation.reset();
                            }}
                            ref={displayNameInput}
                            required
                            value={currentDisplayName}
                        />
                        <TextInput
                            error={
                                serverEmailError ??
                                (emailTouched ? emailError : undefined)
                            }
                            label="Email"
                            maxLength={320}
                            onBlur={() => setEmailTouched(true)}
                            onChange={(event) => {
                                setEmail(event.currentTarget.value);
                                mutation.reset();
                            }}
                            ref={emailInput}
                            required
                            type="email"
                            value={currentEmail}
                        />
                        <ErrorAlert
                            error={hasFieldServerError ? null : mutation.error}
                            title="Profile was not updated"
                        />
                        <Group gap="sm" mt="xs">
                            <Button
                                loading={mutation.isPending}
                                type="submit"
                                variant="filled"
                            >
                                Save changes
                            </Button>
                            {mutation.isSuccess && (
                                <Group c="dimmed" gap={6} role="status">
                                    <IconCheck aria-hidden="true" size={16} />
                                    <Text inherit size="sm">
                                        Profile saved.
                                    </Text>
                                </Group>
                            )}
                        </Group>
                    </Stack>
                </form>
            )}
        </div>
    );
}

function PasskeyItem({
    passkey,
    count,
}: {
    readonly passkey: PasskeyRecord;
    readonly count: number;
}) {
    const queryClient = useQueryClient();
    const [confirm, setConfirm] = useState(false);
    const mutation = useMutation({
        mutationKey: [...accountKeys.passkeys(), passkey.id, 'delete'],
        retry: false,
        mutationFn: () =>
            Effect.runPromise(
                deletePasskey({
                    passkeyId: passkey.id,
                    csrfToken: requireAccountCsrf(),
                }),
            ),
        onSuccess: async () => {
            setConfirm(false);
            await queryClient.invalidateQueries({
                queryKey: accountKeys.passkeys(),
            });
        },
    });
    return (
        <li className={classes.row}>
            <Modal
                centered
                onClose={() => setConfirm(false)}
                opened={confirm}
                title="Delete passkey?"
            >
                <Stack gap="md">
                    <Text size="sm">
                        Delete <strong>{passkey.name}</strong>? You cannot use
                        it to sign in again.
                    </Text>
                    <ErrorAlert
                        error={mutation.error}
                        title="Passkey was not deleted"
                    />
                    <Group justify="flex-end">
                        <Button
                            onClick={() => setConfirm(false)}
                            variant="default"
                        >
                            Cancel
                        </Button>
                        <Button
                            color="red"
                            loading={mutation.isPending}
                            onClick={() => mutation.mutate()}
                            variant="filled"
                        >
                            Delete passkey
                        </Button>
                    </Group>
                </Stack>
            </Modal>
            <div className={classes.rowText}>
                <Group gap="xs">
                    <Text fw={600} size="sm">
                        {passkey.name}
                    </Text>
                    {passkey.backedUp && (
                        <Badge color="gray" size="sm">
                            Synced
                        </Badge>
                    )}
                </Group>
                <Text c="dimmed" size="xs">
                    Added {dateTime.format(new Date(passkey.createdAt))} ·{' '}
                    {passkey.lastUsedAt === null
                        ? 'never used'
                        : `last used ${dateTime.format(new Date(passkey.lastUsedAt))}`}
                </Text>
                {count <= 1 && (
                    <Text c="dimmed" size="xs">
                        Add another passkey before deleting your only sign-in
                        method.
                    </Text>
                )}
            </div>
            <Button
                aria-label={`Delete ${passkey.name}`}
                color="red"
                disabled={count <= 1}
                onClick={() => setConfirm(true)}
                size="xs"
                variant="subtle"
            >
                Delete
            </Button>
        </li>
    );
}

function PasskeysSection() {
    const config = useQuery(authConfigQueryOptions);
    const passkeys = useQuery(passkeysQueryOptions);
    const queryClient = useQueryClient();
    const turnstile = useRef<TurnstileHandle>(null);
    const [name, setName] = useState('My passkey');
    const mutation = useMutation({
        mutationKey: [...accountKeys.passkeys(), 'create'],
        retry: false,
        mutationFn: async (passkeyName: string) => {
            const csrfToken = requireAccountCsrf();
            const siteKey = config.data?.turnstileSiteKey;
            if (siteKey === undefined)
                throw new Error('Authentication configuration is unavailable.');
            const optionsToken = await executeTurnstile(
                turnstile.current,
                siteKey,
                AUTH_TURNSTILE_ACTIONS.registrationOptions,
            );
            const options = await Effect.runPromise(
                getPasskeyRegistrationOptions({
                    turnstileToken: optionsToken,
                    csrfToken,
                }),
            );
            const response = await requestRegistration(options.options);
            const verifyToken = await executeTurnstile(
                turnstile.current,
                siteKey,
                AUTH_TURNSTILE_ACTIONS.registrationVerify,
            );
            return Effect.runPromise(
                verifyPasskeyRegistration({
                    challengeId: options.challengeId,
                    name: passkeyName,
                    response,
                    turnstileToken: verifyToken,
                    csrfToken,
                }),
            );
        },
        onSuccess: async () =>
            queryClient.invalidateQueries({ queryKey: accountKeys.passkeys() }),
    });
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const clean = name.trim();
        if (clean.length > 0 && clean.length <= 100) mutation.mutate(clean);
    };

    return (
        <Stack gap="xl" id="security">
            <ApplicationWorkSurface>
                <ApplicationSectionHeader
                    description="Keep at least two passkeys on separate devices, so losing one does not lock you out."
                    title="Passkeys"
                />
                {passkeys.isPending ? (
                    <Skeleton height={90} />
                ) : passkeys.isError ? (
                    <ErrorAlert
                        error={passkeys.error}
                        title="Passkeys unavailable"
                    />
                ) : (
                    <ul className={classes.rows}>
                        {passkeys.data.passkeys.map((passkey) => (
                            <PasskeyItem
                                count={passkeys.data.passkeys.length}
                                key={passkey.id}
                                passkey={passkey}
                            />
                        ))}
                    </ul>
                )}
            </ApplicationWorkSurface>
            <ApplicationWorkSurface>
                <ApplicationSectionHeader
                    description="Your browser asks where to save it: this device, a phone, or a security key."
                    title="Add a passkey"
                />
                <Stack gap="md">
                    {config.isError && (
                        <Alert
                            color="red"
                            role="alert"
                            title="Human verification unavailable"
                        >
                            <Stack align="flex-start" gap="xs">
                                <Text size="sm">{config.error.message}</Text>
                                <Button
                                    onClick={() => void config.refetch()}
                                    size="xs"
                                    variant="default"
                                >
                                    Retry
                                </Button>
                            </Stack>
                        </Alert>
                    )}
                    {config.data?.turnstileSiteKey !== null &&
                        config.data?.turnstileSiteKey !== undefined && (
                            <Turnstile
                                ref={turnstile}
                                siteKey={config.data.turnstileSiteKey}
                            />
                        )}
                    <form onSubmit={submit}>
                        <Stack gap="md">
                            <TextInput
                                label="New passkey name"
                                maxLength={100}
                                onChange={(event) => {
                                    setName(event.currentTarget.value);
                                    mutation.reset();
                                }}
                                required
                                value={name}
                            />
                            <ErrorAlert
                                error={mutation.error}
                                title="Passkey could not be added"
                            />
                            <Group gap="sm" mt="xs">
                                <Button
                                    disabled={
                                        !supportsPasskeys() ||
                                        config.data === undefined
                                    }
                                    leftSection={
                                        <IconPlus
                                            aria-hidden="true"
                                            size={16}
                                        />
                                    }
                                    loading={mutation.isPending}
                                    type="submit"
                                    variant="filled"
                                >
                                    Add passkey
                                </Button>
                                {mutation.isSuccess && (
                                    <Group c="dimmed" gap={6} role="status">
                                        <IconCheck
                                            aria-hidden="true"
                                            size={16}
                                        />
                                        <Text inherit size="sm">
                                            Passkey added.
                                        </Text>
                                    </Group>
                                )}
                            </Group>
                        </Stack>
                    </form>
                </Stack>
            </ApplicationWorkSurface>
        </Stack>
    );
}

function DangerSection({
    userId,
    username,
}: {
    readonly userId: number;
    readonly username: string;
}) {
    const queryClient = useQueryClient();
    const navigate = useNavigate();
    const config = useQuery(authConfigQueryOptions);
    const turnstile = useRef<TurnstileHandle>(null);
    const freshAuthentication = async () => {
        const siteKey = config.data?.turnstileSiteKey;
        if (siteKey === undefined)
            throw new Error('Authentication configuration is unavailable.');
        const optionsToken = await executeTurnstile(
            turnstile.current,
            siteKey,
            AUTH_TURNSTILE_ACTIONS.authenticationOptions,
        );
        const options = await Effect.runPromise(
            getAuthenticationOptions({ turnstileToken: optionsToken }),
        );
        const response = await requestAuthentication(options.options);
        const verifyToken = await executeTurnstile(
            turnstile.current,
            siteKey,
            AUTH_TURNSTILE_ACTIONS.authenticationVerify,
        );
        const authenticated = await Effect.runPromise(
            verifyAuthentication({
                challengeId: options.challengeId,
                turnstileToken: verifyToken,
                response,
            }),
        );
        if (authenticated.user.id !== userId)
            throw new Error('Use a passkey for this account.');
    };
    const freshCsrf = () => {
        const csrfToken = readCsrfToken();
        if (csrfToken === undefined)
            throw new Error('The refreshed session security token is missing.');
        return csrfToken;
    };
    const wipe = useMutation({
        mutationKey: [...accountKeys.profile(), 'wipe'],
        retry: false,
        mutationFn: async (input: { readonly confirmation: string }) => {
            await freshAuthentication();
            return Effect.runPromise(
                wipeAccount({ ...input, csrfToken: freshCsrf() }),
            );
        },
        onSuccess: async () =>
            queryClient.invalidateQueries({ queryKey: ['protected'] }),
    });
    const remove = useMutation({
        mutationKey: [...accountKeys.profile(), 'delete'],
        retry: false,
        mutationFn: async (input: { readonly confirmation: string }) => {
            await freshAuthentication();
            return Effect.runPromise(
                deleteAccount({ ...input, csrfToken: freshCsrf() }),
            );
        },
    });
    const [action, setAction] = useState<'wipe' | 'delete' | null>(null);
    const [confirmation, setConfirmation] = useState('');
    const close = () => {
        setAction(null);
        setConfirmation('');
        wipe.reset();
        remove.reset();
    };
    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (action === 'wipe')
            wipe.mutate({ confirmation }, { onSuccess: close });
        if (action === 'delete')
            remove.mutate(
                { confirmation },
                {
                    onSuccess: () => {
                        clearAuthenticatedCache(queryClient);
                        void navigate('/login', { replace: true });
                    },
                },
            );
    };
    const pending = wipe.isPending || remove.isPending;
    const error = wipe.error ?? remove.error;
    return (
        <ApplicationWorkSurface>
            <ApplicationSectionHeader
                description="Both actions ask for a fresh passkey check and your username."
                title="Danger zone"
            />
            {config.isError && (
                <Alert
                    color="red"
                    mb="md"
                    role="alert"
                    title="Human verification unavailable"
                >
                    <Stack align="flex-start" gap="xs">
                        <Text size="sm">{config.error.message}</Text>
                        <Button
                            onClick={() => void config.refetch()}
                            size="xs"
                            variant="default"
                        >
                            Retry
                        </Button>
                    </Stack>
                </Alert>
            )}
            {config.data?.turnstileSiteKey !== null &&
                config.data?.turnstileSiteKey !== undefined && (
                    <Turnstile
                        ref={turnstile}
                        siteKey={config.data.turnstileSiteKey}
                    />
                )}
            <Modal
                centered
                closeOnClickOutside={!pending}
                onClose={close}
                opened={action !== null}
                title={
                    action === 'delete'
                        ? 'Delete account?'
                        : 'Clear reader data?'
                }
            >
                <form onSubmit={submit}>
                    <Stack gap="md">
                        <Text size="sm">
                            {action === 'delete'
                                ? 'This permanently deletes your account, passkeys, tokens, subscriptions, and private reader state.'
                                : 'This removes your subscriptions, categories, import history, and reader state. Your account and passkeys stay active.'}
                        </Text>
                        <Text c="dimmed" size="sm">
                            Confirm with a passkey, then type your username.
                        </Text>
                        <TextInput
                            autoComplete="off"
                            label={`Type ${username} to confirm`}
                            onChange={(event) =>
                                setConfirmation(event.currentTarget.value)
                            }
                            required
                            value={confirmation}
                        />
                        <ErrorAlert error={error} title="Action failed" />
                        <Group justify="flex-end">
                            <Button
                                disabled={pending}
                                onClick={close}
                                variant="default"
                            >
                                Cancel
                            </Button>
                            <Button
                                color="red"
                                disabled={
                                    confirmation !== username ||
                                    config.data === undefined
                                }
                                loading={pending}
                                type="submit"
                                variant="filled"
                            >
                                Confirm with passkey
                            </Button>
                        </Group>
                    </Stack>
                </form>
            </Modal>
            <ul className={classes.rows}>
                <li className={classes.row}>
                    <div className={classes.rowText}>
                        <Text fw={600} size="sm">
                            Clear reader data
                        </Text>
                        <Text c="dimmed" size="sm">
                            Keep your account but remove subscriptions and
                            private reader state.
                        </Text>
                    </div>
                    <Button
                        className={classes.dangerButton}
                        color="red"
                        onClick={() => setAction('wipe')}
                        variant="outline"
                    >
                        Clear data
                    </Button>
                </li>
                <li className={classes.row}>
                    <div className={classes.rowText}>
                        <Text fw={600} size="sm">
                            Delete account
                        </Text>
                        <Text c="dimmed" size="sm">
                            Permanently remove this Larafeed account.
                        </Text>
                    </div>
                    <Button
                        className={classes.dangerButton}
                        color="red"
                        onClick={() => setAction('delete')}
                        variant="outline"
                    >
                        Delete account
                    </Button>
                </li>
            </ul>
        </ApplicationWorkSurface>
    );
}

export function SecurityPage() {
    const profile = useQuery(accountQueryOptions);
    const location = useLocation();
    const section = location.hash === '#security' ? 'security' : 'profile';
    const title = section === 'security' ? 'Security' : 'Profile';

    return (
        <ApplicationPage
            activePage="settings"
            pageTitle={title}
            settingsNavigation
        >
            <ApplicationSettingsContent title={title}>
                {section === 'security' ? (
                    <PasskeysSection />
                ) : (
                    <>
                        <ApplicationWorkSurface>
                            <ProfileSection />
                        </ApplicationWorkSurface>
                        {profile.data !== undefined && (
                            <DangerSection
                                userId={profile.data.id}
                                username={profile.data.username}
                            />
                        )}
                    </>
                )}
            </ApplicationSettingsContent>
        </ApplicationPage>
    );
}
