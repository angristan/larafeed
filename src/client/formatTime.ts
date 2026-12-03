const relativeTimeFormatter = new Intl.RelativeTimeFormat(undefined, {
    numeric: 'auto',
});

const dateFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
});

const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
});

const relativeUnits = [
    ['year', 31_536_000],
    ['month', 2_592_000],
    ['week', 604_800],
    ['day', 86_400],
    ['hour', 3_600],
    ['minute', 60],
] as const;

/** "3 hours ago", "yesterday", "in 2 minutes", in the user's locale. */
export function formatRelativeTime(timestamp: number): string {
    const seconds = Math.round((timestamp - Date.now()) / 1_000);

    for (const [unit, duration] of relativeUnits) {
        if (Math.abs(seconds) >= duration) {
            return relativeTimeFormatter.format(
                Math.round(seconds / duration),
                unit,
            );
        }
    }

    return relativeTimeFormatter.format(seconds, 'second');
}

/** Medium date and short time, in the user's locale. */
export function formatDateTime(timestamp: number | Date): string {
    return dateTimeFormatter.format(timestamp);
}

/** Medium date, in the user's locale. */
export function formatDate(timestamp: number | Date): string {
    return dateFormatter.format(timestamp);
}
