import {
    type CreateOpmlImportRequest,
    OpmlImportListResponse,
    OpmlImportResponse,
} from '@shared/schemas/opml';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type OpmlImport = typeof OpmlImportResponse.Type;
export type OpmlImportList = typeof OpmlImportListResponse.Type;

export interface CreateOpmlImportInput {
    readonly opml: typeof CreateOpmlImportRequest.Type.opml;
    readonly filename?: typeof CreateOpmlImportRequest.Type.filename;
    readonly csrfToken: string;
}

export class OpmlClientError extends ApiClientError {
    readonly _tag = 'OpmlClientError';
    override readonly name = 'OpmlClientError';
}

const { requestJson } = jsonClient('OPML', OpmlClientError);

export const createOpmlImport = Effect.fn('OpmlClient.createImport')(
    (input: CreateOpmlImportInput) =>
        requestJson('/api/opml/imports', OpmlImportResponse, {
            method: 'POST',
            body: {
                opml: input.opml,
                ...(input.filename === undefined
                    ? {}
                    : { filename: input.filename }),
            },
            csrfToken: input.csrfToken,
        }),
);

export const listOpmlImports = Effect.fn('OpmlClient.listImports')(() =>
    requestJson('/api/opml/imports', OpmlImportListResponse),
);

export const getOpmlImport = Effect.fn('OpmlClient.getImport')(
    (importId: number) =>
        requestJson(`/api/opml/imports/${importId}`, OpmlImportResponse),
);
