import {
    AppTokenListResponse,
    type AppTokenScope,
    type CreateAppTokenRequest,
    CreatedAppTokenResponse,
} from '@shared/schemas/auth';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type AppToken = (typeof AppTokenListResponse.Type.tokens)[number];
export type CreatedAppToken = typeof CreatedAppTokenResponse.Type;

export interface CreateAppTokenInput {
    readonly name: typeof CreateAppTokenRequest.Type.name;
    readonly scopes: readonly AppTokenScope[];
    readonly csrfToken: string;
}

export interface RevokeAppTokenInput {
    readonly tokenId: number;
    readonly csrfToken: string;
}

export class AppTokenClientError extends ApiClientError {
    readonly _tag = 'AppTokenClientError';
    override readonly name = 'AppTokenClientError';
}

const { requestJson, requestNoContent } = jsonClient(
    'app token',
    AppTokenClientError,
);

export const listAppTokens = Effect.fn('AppTokenClient.list')(() =>
    requestJson('/api/auth/app-tokens', AppTokenListResponse),
);

export const createAppToken = Effect.fn('AppTokenClient.create')(
    (input: CreateAppTokenInput) =>
        requestJson('/api/auth/app-tokens', CreatedAppTokenResponse, {
            method: 'POST',
            body: { name: input.name, scopes: input.scopes },
            csrfToken: input.csrfToken,
        }),
);

export const revokeAppToken = Effect.fn('AppTokenClient.revoke')(
    (input: RevokeAppTokenInput) =>
        requestNoContent(`/api/auth/app-tokens/${input.tokenId}`, {
            method: 'DELETE',
            csrfToken: input.csrfToken,
        }),
);
