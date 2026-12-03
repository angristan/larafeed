import {
    AccountActionResponse,
    AccountConfirmationRequest,
    AccountProfile,
    AdminOverviewResponse,
    AdminUser,
    UpdateAccountProfileRequest,
    UpdateAdminUserRequest,
} from '@shared/http';
import { Effect, Layer } from 'effect';
import type { Hono } from 'hono';

import { type ApiFailure, Auth, apiRoutes, requestLayer } from '../http/route';
import {
    AccountConflict,
    AccountFreshAuthenticationRequired,
    AccountValidationError,
} from './errors';
import { Account } from './service';

export interface AccountRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Account | Auth, unknown>;
}

export const accountServices = (env: Env) =>
    Account.layer.pipe(Layer.provideMerge(requestLayer(env)));

const validationMessages = {
    displayName: 'Display name must be between 1 and 255 characters',
    email: 'Enter a valid email address',
    confirmation: 'The confirmation does not match your username',
} as const;

const accountFailure = (error: unknown): ApiFailure | undefined => {
    if (error instanceof AccountValidationError) {
        return {
            code: 'validation_error',
            message:
                error.field === undefined
                    ? 'Invalid request'
                    : validationMessages[error.field],
            status: 400,
        };
    }
    if (error instanceof AccountFreshAuthenticationRequired) {
        return {
            code: 'forbidden',
            message: 'Fresh authentication required',
            status: 403,
        };
    }
    if (error instanceof AccountConflict) {
        return {
            code: 'conflict',
            message:
                error.field === 'email'
                    ? 'Email address is already in use'
                    : 'Conflict',
            status: 409,
        };
    }
    return undefined;
};

/** Names the first profile field a body that fails the schema gets wrong. */
const profileValidationError = (body: unknown): AccountValidationError => {
    if (typeof body !== 'object' || body === null) {
        return new AccountValidationError({});
    }
    const invalid = (value: unknown, maxLength: number) =>
        typeof value !== 'string' ||
        value.trim().length === 0 ||
        value.trim().length > maxLength;
    if (invalid(Reflect.get(body, 'displayName'), 255)) {
        return new AccountValidationError({ field: 'displayName' });
    }
    if (invalid(Reflect.get(body, 'email'), 320)) {
        return new AccountValidationError({ field: 'email' });
    }
    return new AccountValidationError({});
};

const expiredCookie = (name: string, httpOnly: boolean): string =>
    `${name}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure; SameSite=Lax${httpOnly ? '; HttpOnly' : ''}`;

export const registerAccountRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: AccountRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? accountServices,
        maxBodyBytes: 64 * 1_024,
        failure: accountFailure,
    });

    route.get('/api/account', { response: AccountProfile }, ({ session }) =>
        Account.use((account) => account.getProfile(session)),
    );

    route.patch(
        '/api/account',
        {
            body: UpdateAccountProfileRequest,
            invalidBody: profileValidationError,
            response: AccountProfile,
        },
        ({ session, body }) =>
            Account.use((account) => account.updateProfile(session, body)),
    );

    route.post(
        '/api/account/wipe',
        { body: AccountConfirmationRequest, response: AccountActionResponse },
        ({ session, body }) =>
            Account.use((account) =>
                account.wipeReaderData(session, body.confirmation),
            ),
    );

    route.delete(
        '/api/account',
        { body: AccountConfirmationRequest, response: AccountActionResponse },
        ({ session, body, responseHeaders }) =>
            Effect.gen(function* () {
                const account = yield* Account;
                const { config } = yield* Auth;
                const result = yield* account.deleteAccount(
                    session,
                    body.confirmation,
                );
                responseHeaders.append(
                    'Set-Cookie',
                    expiredCookie(config.sessionCookie.name, true),
                );
                responseHeaders.append(
                    'Set-Cookie',
                    expiredCookie(config.csrfCookie.name, false),
                );
                return result;
            }),
    );

    route.get(
        '/api/admin/overview',
        { response: AdminOverviewResponse },
        ({ session }) =>
            Account.use((account) => account.adminOverview(session)),
    );

    route.patch(
        '/api/admin/users/:id',
        { ids: ['id'], body: UpdateAdminUserRequest, response: AdminUser },
        ({ session, ids, body }) =>
            Account.use((account) =>
                account.setUserDisabled(session, {
                    userId: ids.id,
                    disabled: body.disabled,
                }),
            ),
    );

    return app;
};
