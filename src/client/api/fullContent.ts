import { EntryFullContentResponse } from '@shared/http';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type EntryFullContentResult = typeof EntryFullContentResponse.Type;

export class FullContentClientError extends ApiClientError {
    readonly _tag = 'FullContentClientError';
    override readonly name = 'FullContentClientError';
}

const { requestJson } = jsonClient('full article', FullContentClientError);

const path = (entryId: number) => `/api/entries/${entryId}/full-content`;

export const getEntryFullContent = Effect.fn('FullContentClient.get')(
    (entryId: number) => requestJson(path(entryId), EntryFullContentResponse),
);

export const fetchEntryFullContent = Effect.fn('FullContentClient.fetch')(
    (entryId: number, csrfToken: string) =>
        requestJson(path(entryId), EntryFullContentResponse, {
            method: 'POST',
            body: {},
            csrfToken,
        }),
);

export const summarizeEntryFullContent = Effect.fn(
    'FullContentClient.summarize',
)((entryId: number, csrfToken: string) =>
    requestJson(`${path(entryId)}/summary`, EntryFullContentResponse, {
        method: 'POST',
        body: {},
        csrfToken,
    }),
);
