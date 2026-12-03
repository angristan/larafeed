import {
    AccessLinkResponse,
    AccountActionResponse,
    AccountProfile,
    AdminOverviewResponse,
    AdminUser,
    type CreateEnrollmentLinkRequest,
} from '@shared/http';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type Account = typeof AccountProfile.Type;
export type AdminOverview = typeof AdminOverviewResponse.Type;
export type ManagedUser = AdminOverview['users'][number];
export type ManagedAccessLink = AdminOverview['accessLinks'][number];

export class AccountClientError extends ApiClientError {
    readonly _tag = 'AccountClientError';
    override readonly name = 'AccountClientError';
}

const { requestJson, requestNoContent } = jsonClient(
    'account',
    AccountClientError,
);

export const getAccount = Effect.fn('AccountClient.get')(() =>
    requestJson('/api/account', AccountProfile),
);
export const updateAccount = Effect.fn('AccountClient.update')(
    (input: {
        readonly email: string;
        readonly displayName: string;
        readonly csrfToken: string;
    }) =>
        requestJson('/api/account', AccountProfile, {
            method: 'PATCH',
            body: { email: input.email, displayName: input.displayName },
            csrfToken: input.csrfToken,
        }),
);
export const wipeAccount = Effect.fn('AccountClient.wipe')(
    (input: { readonly confirmation: string; readonly csrfToken: string }) =>
        requestJson('/api/account/wipe', AccountActionResponse, {
            method: 'POST',
            body: { confirmation: input.confirmation },
            csrfToken: input.csrfToken,
        }),
);
export const deleteAccount = Effect.fn('AccountClient.delete')(
    (input: { readonly confirmation: string; readonly csrfToken: string }) =>
        requestJson('/api/account', AccountActionResponse, {
            method: 'DELETE',
            body: { confirmation: input.confirmation },
            csrfToken: input.csrfToken,
        }),
);
export const getAdminOverview = Effect.fn('AccountClient.adminOverview')(() =>
    requestJson('/api/admin/overview', AdminOverviewResponse),
);
export const setUserDisabled = Effect.fn('AccountClient.setUserDisabled')(
    (input: {
        readonly userId: number;
        readonly disabled: boolean;
        readonly csrfToken: string;
    }) =>
        requestJson(`/api/admin/users/${input.userId}`, AdminUser, {
            method: 'PATCH',
            body: { disabled: input.disabled },
            csrfToken: input.csrfToken,
        }),
);
export const createEnrollmentLink = Effect.fn(
    'AccountClient.createEnrollmentLink',
)(
    (
        input: typeof CreateEnrollmentLinkRequest.Type & {
            readonly csrfToken: string;
        },
    ) =>
        requestJson('/api/auth/admin/enrollment-links', AccessLinkResponse, {
            method: 'POST',
            body: {
                username: input.username,
                email: input.email,
                displayName: input.displayName,
                isAdmin: input.isAdmin,
            },
            csrfToken: input.csrfToken,
        }),
);
export const createRecoveryLink = Effect.fn('AccountClient.createRecoveryLink')(
    (input: { readonly userId: number; readonly csrfToken: string }) =>
        requestJson(
            `/api/auth/admin/users/${input.userId}/recovery-links`,
            AccessLinkResponse,
            {
                method: 'POST',
                body: {},
                csrfToken: input.csrfToken,
            },
        ),
);
export const revokeAccessLink = Effect.fn('AccountClient.revokeAccessLink')(
    (input: { readonly linkId: number; readonly csrfToken: string }) =>
        requestNoContent(`/api/auth/admin/access-links/${input.linkId}`, {
            method: 'DELETE',
            csrfToken: input.csrfToken,
        }),
);
