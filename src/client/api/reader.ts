import {
    ReaderEntryListResponse,
    type ReaderFilter,
    ReaderInteractionResponse,
    type ReaderOrder,
    ReaderReadThroughListResponse,
    ReaderReadThroughResponse,
} from '@shared/http';
import { Effect } from 'effect';

import { jsonClient } from './jsonClient';
import type {
    ReaderCategoryListData,
    ReaderCountsData,
    ReaderEntryDetailData,
    ReaderEntryPageData,
    ReaderSubscriptionListData,
} from './readerDecoders';
import { ReaderClientError } from './readerError';
import { readerEntryListPath } from './readerRequest';

export { ReaderClientError } from './readerError';

// Cached reader data is decoded to plain objects (see readerDecoders.ts).
export type ReaderCategoryList = ReaderCategoryListData;
export type ReaderSubscriptionList = ReaderSubscriptionListData;
export type ReaderCounts = ReaderCountsData;
export type ReaderEntryPage = ReaderEntryPageData;
export type ReaderEntry = ReaderEntryDetailData;
export type ReaderInteraction = typeof ReaderInteractionResponse.Type;
export type ReaderReadThrough = typeof ReaderReadThroughResponse.Type;

export interface ReaderEntryListInput {
    readonly feedId: number | null;
    readonly categoryId: number | null;
    readonly filter: ReaderFilter;
    readonly orderBy: ReaderOrder;
    readonly cursor: string | null;
    readonly pageSize: number;
    /** Only entries ingested at or after this time; needs created_at order. */
    readonly createdFrom?: number;
}

export interface DesiredReadInput {
    readonly entryId: number;
    readonly read: boolean;
    readonly csrfToken: string;
}

export interface DesiredStarInput {
    readonly entryId: number;
    readonly starred: boolean;
    readonly csrfToken: string;
}

export interface DesiredArchiveInput {
    readonly entryId: number;
    readonly archived: boolean;
    readonly csrfToken: string;
}

export interface ReadThroughInput {
    readonly feedId: number;
    readonly csrfToken: string;
}

export interface CategoryReadThroughInput {
    readonly categoryId: number;
    readonly csrfToken: string;
}

const { requestJson } = jsonClient('reader', ReaderClientError);

export const listEntries = Effect.fn('ReaderClient.listEntries')(
    (input: ReaderEntryListInput) =>
        requestJson(readerEntryListPath(input), ReaderEntryListResponse),
);

export const setEntryRead = Effect.fn('ReaderClient.setEntryRead')(
    (input: DesiredReadInput) =>
        requestJson(
            `/api/entries/${input.entryId}/read`,
            ReaderInteractionResponse,
            {
                method: 'PUT',
                body: { read: input.read },
                csrfToken: input.csrfToken,
            },
        ),
);

export const setEntryStarred = Effect.fn('ReaderClient.setEntryStarred')(
    (input: DesiredStarInput) =>
        requestJson(
            `/api/entries/${input.entryId}/star`,
            ReaderInteractionResponse,
            {
                method: 'PUT',
                body: { starred: input.starred },
                csrfToken: input.csrfToken,
            },
        ),
);

export const setEntryArchived = Effect.fn('ReaderClient.setEntryArchived')(
    (input: DesiredArchiveInput) =>
        requestJson(
            `/api/entries/${input.entryId}/archive`,
            ReaderInteractionResponse,
            {
                method: 'PUT',
                body: { archived: input.archived },
                csrfToken: input.csrfToken,
            },
        ),
);

export const markFeedReadThrough = Effect.fn(
    'ReaderClient.markFeedReadThrough',
)((input: ReadThroughInput) =>
    requestJson(
        `/api/subscriptions/${input.feedId}/read-through`,
        ReaderReadThroughResponse,
        {
            method: 'PUT',
            body: {},
            csrfToken: input.csrfToken,
        },
    ),
);

/** Marks every feed of a category as read in one request. */
export const markCategoryReadThrough = Effect.fn(
    'ReaderClient.markCategoryReadThrough',
)((input: CategoryReadThroughInput) =>
    requestJson(
        `/api/categories/${input.categoryId}/read-through`,
        ReaderReadThroughListResponse,
        {
            method: 'PUT',
            body: {},
            csrfToken: input.csrfToken,
        },
    ),
);
