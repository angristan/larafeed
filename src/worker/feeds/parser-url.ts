export const resolveHttpUrl = (
    value: string | undefined,
    baseUrl: URL,
): string | null => {
    if (value === undefined || value.length > 8_192) {
        return null;
    }
    try {
        const url = new URL(value, baseUrl);
        return (url.protocol === 'http:' || url.protocol === 'https:') &&
            url.username === '' &&
            url.password === ''
            ? url.href
            : null;
    } catch {
        return null;
    }
};
