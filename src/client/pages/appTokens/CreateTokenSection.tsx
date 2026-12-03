import {
    Alert,
    Button,
    Checkbox,
    Code,
    CopyButton,
    Group,
    Stack,
    Text,
    TextInput,
} from '@mantine/core';
import type { AppTokenScope } from '@shared/schemas/auth';
import { IconCheck, IconCopy, IconKey } from '@tabler/icons-react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useCallback, useState } from 'react';

import type { CreatedAppToken } from '../../api/appTokens';
import { ApplicationSectionHeader } from '../../components/ApplicationPage';
import { ErrorAlert } from '../../components/ErrorAlert';
import { createAppTokenMutationOptions } from '../../queries/appTokens';
import classes from '../AppTokensPage.module.css';
import { appTokenScopes, isAppTokenScope, scopePresentation } from './scopes';

/** The token form, and the new token's secret until the user dismisses it. */
export function CreateTokenSection() {
    const queryClient = useQueryClient();
    const [name, setName] = useState('');
    const [nameTouched, setNameTouched] = useState(false);
    const [scopes, setScopes] = useState<readonly AppTokenScope[]>([]);
    const [scopesTouched, setScopesTouched] = useState(false);
    const [plaintextToken, setPlaintextToken] = useState<string | null>(null);

    const revealCreatedToken = useCallback((created: CreatedAppToken) => {
        setPlaintextToken(created.plaintextToken);
    }, []);
    const createMutation = useMutation(
        createAppTokenMutationOptions(queryClient, revealCreatedToken),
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

    return (
        <section aria-labelledby="create-token-heading">
            <ApplicationSectionHeader
                description="Use a separate token for each client so you can revoke access independently."
                title={
                    <span id="create-token-heading">Create an app token</span>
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
                        error={scopesTouched ? scopesError : undefined}
                        label="Allowed APIs"
                        onChange={handleScopeChange}
                        required
                        value={[...scopes]}
                    >
                        <Stack gap="sm" mt="xs">
                            {appTokenScopes.map((scope) => (
                                <Checkbox
                                    description={
                                        scopePresentation[scope].description
                                    }
                                    disabled={createMutation.isPending}
                                    key={scope}
                                    label={scopePresentation[scope].label}
                                    value={scope}
                                />
                            ))}
                        </Stack>
                    </Checkbox.Group>

                    <ErrorAlert
                        error={createMutation.error}
                        title="Token could not be created"
                    />

                    <Group mt="xs">
                        <Button
                            disabled={
                                nameError !== undefined ||
                                scopesError !== undefined
                            }
                            leftSection={
                                <IconKey aria-hidden="true" size={16} />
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
                                    Larafeed shows it only once. It cannot be
                                    recovered after you dismiss this message or
                                    leave this page.
                                </Text>
                                <Code
                                    block
                                    aria-label="New app token"
                                    className={classes.secret}
                                >
                                    {plaintextToken}
                                </Code>
                                <Group gap="xs">
                                    <CopyButton value={plaintextToken}>
                                        {({ copied, copy }) => (
                                            <Button
                                                leftSection={
                                                    copied ? (
                                                        <IconCheck
                                                            aria-hidden="true"
                                                            size={16}
                                                        />
                                                    ) : (
                                                        <IconCopy
                                                            aria-hidden="true"
                                                            size={16}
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
                                        onClick={() => setPlaintextToken(null)}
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
    );
}
