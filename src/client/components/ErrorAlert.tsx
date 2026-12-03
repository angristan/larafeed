import { Alert, Button, Stack, Text } from '@mantine/core';
import { IconRefresh } from '@tabler/icons-react';

/** Shows a failed request's message, or nothing when there is no error. */
export function ErrorAlert({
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

/** A failed query's message with a button that runs it again. */
export function RetryAlert({
    error,
    onRetry,
    title,
}: {
    readonly error: Error;
    readonly onRetry: () => void;
    readonly title: string;
}) {
    return (
        <Alert color="red" role="alert" title={title}>
            <Stack align="flex-start" gap="sm">
                <Text size="sm">{error.message}</Text>
                <Button
                    leftSection={<IconRefresh aria-hidden="true" size={16} />}
                    onClick={onRetry}
                    size="xs"
                    variant="default"
                >
                    Retry
                </Button>
            </Stack>
        </Alert>
    );
}
