import {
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

import { deletePasskey, type PasskeyRecord } from '../../api/auth';
import { supportsPasskeys } from '../../auth/ceremony';
import { addPasskey } from '../../auth/passkeyFlows';
import {
    ApplicationSectionHeader,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import type { TurnstileHandle } from '../../components/Turnstile';
import { formatDateTime } from '../../formatTime';
import {
    accountKeys,
    passkeysQueryOptions,
    requireAccountCsrf,
} from '../../queries/account';
import { authConfigQueryOptions } from '../../queries/auth';
import classes from '../SecurityPage.module.css';
import { HumanVerification } from './HumanVerification';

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
                    Added {formatDateTime(passkey.createdAt)} ·{' '}
                    {passkey.lastUsedAt === null
                        ? 'never used'
                        : `last used ${formatDateTime(passkey.lastUsedAt)}`}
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

export function PasskeysSection() {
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
            return addPasskey(turnstile.current, siteKey, {
                name: passkeyName,
                csrfToken,
            });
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
                    <HumanVerification turnstile={turnstile} />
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
