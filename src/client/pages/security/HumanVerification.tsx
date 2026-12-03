import { Alert, Button, type MantineSpacing, Stack, Text } from '@mantine/core';
import { useQuery } from '@tanstack/react-query';
import type { Ref } from 'react';

import { Turnstile, type TurnstileHandle } from '../../components/Turnstile';
import { authConfigQueryOptions } from '../../queries/auth';

/** The Turnstile widget that guards passkey ceremonies, or why it is missing. */
export function HumanVerification({
    mb,
    turnstile,
}: {
    readonly mb?: MantineSpacing;
    readonly turnstile: Ref<TurnstileHandle>;
}) {
    const config = useQuery(authConfigQueryOptions);
    const siteKey = config.data?.turnstileSiteKey;

    return (
        <>
            {config.isError && (
                <Alert
                    color="red"
                    mb={mb}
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
            {siteKey !== null && siteKey !== undefined && (
                <Turnstile ref={turnstile} siteKey={siteKey} />
            )}
        </>
    );
}
