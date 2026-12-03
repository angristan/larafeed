import {
    Alert,
    Button,
    Checkbox,
    Group,
    Stack,
    Text,
    TextInput,
} from '@mantine/core';
import { IconUserPlus } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';

import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../formatTime';
import { createEnrollmentLinkMutationOptions } from '../../queries/account';
import classes from '../AdminUsersPage.module.css';
import { CopyLink } from './CopyLink';
export function EnrollmentForm() {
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
                                    {formatDateTime(mutation.data.expiresAt)}.
                                    It is shown only once.
                                </Text>
                            </Stack>
                        </Alert>
                    )}
                </Stack>
            </form>
        </section>
    );
}
