import { Button, Group } from '@mantine/core';

/**
 * The button row shared by the reader's form modals: Cancel, then the
 * primary action, aligned right.
 */
export function ModalActions({
    onCancel,
    submitLabel,
    submitDisabled = false,
    submitLoading = false,
}: {
    readonly onCancel: () => void;
    readonly submitLabel: string;
    readonly submitDisabled?: boolean;
    readonly submitLoading?: boolean;
}) {
    return (
        <Group justify="flex-end" mt="lg">
            <Button onClick={onCancel} type="button" variant="default">
                Cancel
            </Button>
            <Button
                disabled={submitDisabled}
                loading={submitLoading}
                type="submit"
            >
                {submitLabel}
            </Button>
        </Group>
    );
}
