import { Effect, Schema } from 'effect';
import type { Context } from 'hono';

import type { RateLimited, StorageError } from '../errors';
import { ValidationError } from '../errors';
import {
    isRequestBodyTooLarge,
    type RequestBodyError,
    readBoundedRequestBody,
} from '../http/request-body';
import type { Auth, servicesPerEnv } from '../http/route';
import type { Reader } from '../reader/service';
import type { Subscriptions } from '../subscriptions/service';
import type { Compat } from './repository';

// A NetNewsWire edit-tag request carries up to 1,000 long-form item IDs of
// about 50 bytes each, more when the client percent-encodes them.
const MAX_FORM_BYTES = 128 * 1_024;
const MAX_URL_BYTES = 16 * 1_024;
const NO_STORE = 'no-store';

export type CompatibilityContext = Context<{ Bindings: Env }>;

export type CompatibilityServices = Compat | Reader | Subscriptions | Auth;

export type CompatibilityRateLimit = (
    env: Env,
    key: string,
) => Effect.Effect<void, RateLimited | StorageError>;

/** What the Google Reader and Fever routes share. */
export interface CompatibilityRouteOptions {
    readonly provideServices: ReturnType<
        typeof servicesPerEnv<CompatibilityServices, unknown>
    >;
    readonly loginRateLimit: CompatibilityRateLimit;
    readonly syncRateLimit: CompatibilityRateLimit;
    readonly nowSeconds: Effect.Effect<number>;
}

const headers = (contentType: string): Headers =>
    new Headers({ 'cache-control': NO_STORE, 'content-type': contentType });
export const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), {
        status,
        headers: headers('application/json; charset=UTF-8'),
    });
export const text = (body: string, status = 200): Response =>
    new Response(body, {
        status,
        headers: headers('text/plain; charset=UTF-8'),
    });

const readForm = (
    request: Request,
): Effect.Effect<URLSearchParams, ValidationError | RequestBodyError> => {
    const mediaType =
        request.headers
            .get('content-type')
            ?.split(';', 1)[0]
            ?.trim()
            .toLowerCase() ?? '';
    if (mediaType !== '' && mediaType !== 'application/x-www-form-urlencoded') {
        return Effect.fail(new ValidationError());
    }

    return readBoundedRequestBody(request, MAX_FORM_BYTES).pipe(
        Effect.mapError((error) =>
            isRequestBodyTooLarge(error) ? error : new ValidationError(),
        ),
        Effect.flatMap((body) =>
            Effect.try({
                try: () =>
                    new URLSearchParams(
                        new TextDecoder('utf-8', { fatal: true }).decode(body),
                    ),
                catch: () => new ValidationError(),
            }),
        ),
    );
};

export const requestParameters = (
    request: Request,
): Effect.Effect<URLSearchParams, ValidationError | RequestBodyError> =>
    Effect.gen(function* () {
        if (new TextEncoder().encode(request.url).byteLength > MAX_URL_BYTES) {
            return yield* Effect.fail(new ValidationError());
        }
        const parameters = new URLSearchParams(new URL(request.url).search);
        if (request.method === 'POST') {
            const form = yield* readForm(request);
            for (const [key, value] of form) parameters.append(key, value);
        }
        return parameters;
    });

/**
 * Decodes `parameters` with `schema`, reading the first value of each key
 * as URLSearchParams.get does: clients repeat keys, and a query-string value
 * comes before the form. Unknown keys are ignored.
 */
export const decodeParameters = <S extends Schema.ConstraintDecoder<unknown>>(
    parameters: URLSearchParams,
    schema: S,
): Effect.Effect<S['Type'], ValidationError> =>
    Schema.decodeUnknownEffect(schema)(
        Object.fromEntries(
            Array.from(new Set(parameters.keys()), (key) => [
                key,
                parameters.get(key),
            ]),
        ),
    ).pipe(Effect.mapError(() => new ValidationError()));

/**
 * Decimal digits, leading zeros allowed, read as an integer from `minimum`
 * to `maximum`. Digits always parse to an integer, so a safe `maximum`
 * keeps the result a safe integer.
 */
export const IntFromDigits = (minimum: number, maximum: number) =>
    Schema.String.check(Schema.isPattern(/^\d+$/u)).pipe(
        Schema.decodeTo(
            Schema.FiniteFromString.check(
                Schema.isBetween({ minimum, maximum }),
            ),
        ),
    );

export const requiredValue = (
    parameters: URLSearchParams,
    key: string,
    maximum = 2_048,
): Effect.Effect<string, ValidationError> => {
    const value = parameters.get(key);
    return value !== null && value.length > 0 && value.length <= maximum
        ? Effect.succeed(value)
        : Effect.fail(new ValidationError());
};

export const parseBoundedInt = (
    value: string | null,
    maximum: number,
    allowZero = false,
): Effect.Effect<number | undefined, ValidationError> => {
    if (value === null) return Effect.succeed(undefined);
    if (!/^\d+$/u.test(value)) {
        return Effect.fail(new ValidationError());
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) &&
        parsed <= maximum &&
        (allowZero ? parsed >= 0 : parsed > 0)
        ? Effect.succeed(parsed)
        : Effect.fail(new ValidationError());
};

const remoteIp = (context: CompatibilityContext): string =>
    context.req.header('CF-Connecting-IP') ?? 'local-development';

export const preAuthenticationRateLimitKey = (
    context: CompatibilityContext,
    protocol: 'fever' | 'google',
): string => `compat:${protocol}:pre-auth:${remoteIp(context)}`;
