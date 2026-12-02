import { describe, expect, it } from 'vitest';

import { feedHealthNote } from './feedHealth';

const now = Date.parse('2026-12-02T20:00:00Z');
const hour = 3_600_000;

const refresh = (successful: boolean, httpStatus: number | null) => ({
    id: 1,
    refreshedAt: now,
    successful,
    notModified: false,
    httpStatus,
    entriesCreated: 0,
    errorClass: successful ? null : 'FeedHttpError',
    errorMessage: null,
});

const healthy = {
    consecutiveFailures: 0,
    isGone: false,
    lastErrorClass: null,
    lastSuccessfulRefreshAt: now - hour,
    movedToUrl: null,
    refreshes: [refresh(true, 200)],
};

describe('feedHealthNote', () => {
    it('says nothing about a feed that refreshes', () => {
        expect(feedHealthNote(healthy, now)).toBeNull();
    });

    it('names the HTTP status of the latest failure and the last success', () => {
        expect(
            feedHealthNote(
                {
                    ...healthy,
                    consecutiveFailures: 9,
                    lastErrorClass: 'FeedHttpError',
                    lastSuccessfulRefreshAt: now - 76 * hour,
                    refreshes: [
                        refresh(false, 403),
                        refresh(false, 429),
                        refresh(true, 200),
                    ],
                },
                now,
            ),
        ).toBe('HTTP 403 · updated 3 days ago');
    });

    it('describes failures without an HTTP error by their class', () => {
        expect(
            feedHealthNote(
                {
                    ...healthy,
                    consecutiveFailures: 1,
                    lastErrorClass: 'FeedParseError',
                    lastSuccessfulRefreshAt: now - hour,
                    refreshes: [refresh(false, 200)],
                },
                now,
            ),
        ).toBe('Not a feed · updated 1 hour ago');
    });

    it('prefers moved and gone over the raw status', () => {
        const failing = {
            ...healthy,
            consecutiveFailures: 14,
            lastSuccessfulRefreshAt: null,
            refreshes: [refresh(false, 410)],
        };
        expect(
            feedHealthNote(
                { ...failing, movedToUrl: 'https://example.com/feed' },
                now,
            ),
        ).toBe('Moved · never updated');
        expect(feedHealthNote({ ...failing, isGone: true }, now)).toBe(
            'Gone · never updated',
        );
    });
});
