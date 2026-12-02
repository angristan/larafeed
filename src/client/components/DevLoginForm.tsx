import { Autocomplete, Button, Divider, Stack } from '@mantine/core';
import { useMutation } from '@tanstack/react-query';
import { Effect } from 'effect';
import { type FormEvent, type ReactElement, useState } from 'react';

import {
    AuthClientError,
    type AuthenticatedSession,
    devLogin,
} from '../api/auth';
import { authKeys } from '../queries/auth';

/** Username the Worker creates when the local database has no users. */
const FIRST_USER_USERNAME = 'dev';

interface DevLoginFormProps {
    /** Enabled usernames from the auth config. Empty when no user exists. */
    readonly usernames: readonly string[];
    readonly onSignedIn: (session: AuthenticatedSession) => void;
}

function initialUsername(usernames: readonly string[]): string {
    if (usernames.length === 0) {
        return FIRST_USER_USERNAME;
    }
    return usernames.length === 1 ? (usernames[0] ?? '') : '';
}

function errorMessage(error: Error): string {
    return error instanceof AuthClientError
        ? error.message
        : 'Larafeed could not sign you in. Try again.';
}

/**
 * Passkey-free sign-in for local development. The login page renders it only
 * when the auth config reports that the Worker enabled it.
 */
export function DevLoginForm({
    usernames,
    onSignedIn,
}: DevLoginFormProps): ReactElement {
    const [username, setUsername] = useState(() => initialUsername(usernames));
    const mutation = useMutation({
        mutationKey: [...authKeys.all, 'dev-login'],
        retry: false,
        mutationFn: (value: string) =>
            Effect.runPromise(devLogin({ username: value })),
        onSuccess: onSignedIn,
    });
    const trimmed = username.trim();

    const handleSubmit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (trimmed.length > 0) {
            mutation.mutate(trimmed);
        }
    };

    return (
        <Stack gap="sm">
            <Divider label="Local development only" labelPosition="center" />
            <form onSubmit={handleSubmit}>
                <Stack gap="sm">
                    <Autocomplete
                        label="Username"
                        description={
                            usernames.length === 0
                                ? `No users yet. Signing in creates the admin user “${FIRST_USER_USERNAME}”.`
                                : undefined
                        }
                        data={[...usernames]}
                        value={username}
                        onChange={setUsername}
                        error={
                            mutation.error
                                ? errorMessage(mutation.error)
                                : undefined
                        }
                        autoComplete="off"
                        spellCheck={false}
                        maxLength={100}
                        required
                    />
                    <Button
                        type="submit"
                        variant="default"
                        fullWidth
                        loading={mutation.isPending}
                        disabled={trimmed.length === 0}
                    >
                        Sign in without passkey
                    </Button>
                </Stack>
            </form>
        </Stack>
    );
}
