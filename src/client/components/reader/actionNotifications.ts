import { notifications } from '@mantine/notifications';

/**
 * Confirms an action whose result is not visible where the user clicked.
 * One line: a title that repeats the message adds nothing.
 */
export const notifyDone = (message: string) => {
    notifications.show({ message, color: 'green', withBorder: true });
};

export const feedRefreshQueuedMessage = (feedName: string) =>
    `Refresh queued for ${feedName}`;

export const notifyActionError = (title: string, error: Error) => {
    notifications.show({
        title,
        message: error.message,
        color: 'red',
        withBorder: true,
    });
};
