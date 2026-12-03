import { EntrySummaryResponse } from '@shared/http';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type EntrySummaryResult = typeof EntrySummaryResponse.Type;

export class SummaryClientError extends ApiClientError {
    readonly _tag = 'SummaryClientError';
    override readonly name = 'SummaryClientError';
}

const { requestJson } = jsonClient('summary', SummaryClientError);

const path = (entryId: number) => `/api/entries/${entryId}/summary`;

export const getEntrySummary = Effect.fn('SummaryClient.get')(
    (entryId: number) => requestJson(path(entryId), EntrySummaryResponse),
);

export const generateEntrySummary = Effect.fn('SummaryClient.generate')(
    (entryId: number, csrfToken: string) =>
        requestJson(path(entryId), EntrySummaryResponse, {
            method: 'POST',
            body: {},
            csrfToken,
        }),
);
