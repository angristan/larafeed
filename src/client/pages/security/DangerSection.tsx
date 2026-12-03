import { Button, Group, Modal, Stack, Text, TextInput } from '@mantine/core';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useRef, useState } from 'react';
import { useNavigate } from 'react-router';

import { signInWithPasskey } from '../../auth/passkeyFlows';
import {
    ApplicationSectionHeader,
    ApplicationWorkSurface,
} from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import type { TurnstileHandle } from '../../components/Turnstile';
import {
    deleteAccountMutationOptions,
    wipeAccountMutationOptions,
} from '../../queries/account';
import {
    authConfigQueryOptions,
    clearAuthenticatedCache,
} from '../../queries/auth';
import classes from '../SecurityPage.module.css';
import { HumanVerification } from './HumanVerification';
export function DangerSection({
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
    const confirmWithPasskey = async () => {
        const siteKey = config.data?.turnstileSiteKey;
        if (siteKey === undefined)
            throw new Error('Authentication configuration is unavailable.');
        const session = await signInWithPasskey(turnstile.current, siteKey);
        if (session.user.id !== userId)
            throw new Error('Use a passkey for this account.');
    };
    const wipe = useMutation(
        wipeAccountMutationOptions(queryClient, confirmWithPasskey),
    );
    const remove = useMutation(
        deleteAccountMutationOptions(confirmWithPasskey),
    );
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
            <HumanVerification mb="md" turnstile={turnstile} />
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
