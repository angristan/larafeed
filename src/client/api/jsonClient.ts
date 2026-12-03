import { type ApiErrorCode, ApiErrorResponse } from '@shared/http';
import { Effect, Schema } from 'effect';

export type ClientErrorKind = 'transport' | 'status' | 'decode';

/**
 * Base class for the error each API area throws. `kind` tells which step
 * failed: the network call, a non-2xx status, or reading the body.
 */
export class ApiClientError extends Error {
    constructor(
        readonly kind: ClientErrorKind,
        message: string,
        readonly status?: number,
        readonly code?: ApiErrorCode,
        cause?: unknown,
    ) {
        super(message, { cause });
    }
}

export type ClientErrorClass<E extends ApiClientError> = new (
    kind: ClientErrorKind,
    message: string,
    status?: number,
    code?: ApiErrorCode,
    cause?: unknown,
) => E;

export interface JsonRequestOptions {
    readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    readonly body?: unknown;
    readonly csrfToken?: string;
    readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Builds the fetch helpers for one API area. Failures use the area's own
 * error class, and messages name the area: with `area` "OPML", a network
 * failure reads "The OPML service is unavailable."
 */
export function jsonClient<E extends ApiClientError>(
    area: string,
    ClientError: ClientErrorClass<E>,
) {
    const send = (path: string, options: JsonRequestOptions) => {
        const method = options.method ?? 'GET';
        return Effect.tryPromise({
            try: (signal) =>
                fetch(path, {
                    method,
                    credentials: 'same-origin',
                    headers: {
                        Accept: 'application/json',
                        ...(method === 'GET'
                            ? {}
                            : { 'Content-Type': 'application/json' }),
                        ...(options.csrfToken === undefined
                            ? {}
                            : { 'X-CSRF-Token': options.csrfToken }),
                        ...options.headers,
                    },
                    ...(options.body === undefined
                        ? {}
                        : { body: JSON.stringify(options.body) }),
                    signal,
                }),
            catch: (cause) =>
                new ClientError(
                    'transport',
                    `The ${area} service is unavailable.`,
                    undefined,
                    undefined,
                    cause,
                ),
        });
    };

    const readJson = (response: Response) =>
        Effect.tryPromise({
            try: (): Promise<unknown> => response.json(),
            catch: (cause) =>
                new ClientError(
                    'decode',
                    `The ${area} service returned invalid JSON.`,
                    response.status,
                    undefined,
                    cause,
                ),
        });

    // Prefers the server's own message when the body is an API error.
    const failWithStatus = (response: Response) =>
        Effect.gen(function* () {
            const body = yield* readJson(response);
            const error = yield* Schema.decodeUnknownEffect(ApiErrorResponse)(
                body,
            ).pipe(
                Effect.match({
                    onFailure: () =>
                        new ClientError(
                            'status',
                            `The ${area} service returned status ${response.status}.`,
                            response.status,
                        ),
                    onSuccess: ({ error }) =>
                        new ClientError(
                            'status',
                            error.message,
                            response.status,
                            error.code,
                        ),
                }),
            );
            return yield* Effect.fail(error);
        });

    /** Sends a request and decodes the JSON answer with `schema`. */
    const requestJson = <A>(
        path: string,
        schema: Schema.Decoder<A, never>,
        options: JsonRequestOptions = {},
    ): Effect.Effect<A, E> =>
        Effect.gen(function* () {
            const response = yield* send(path, options);
            if (!response.ok) return yield* failWithStatus(response);
            const body = yield* readJson(response);
            return yield* Schema.decodeUnknownEffect(schema)(body).pipe(
                Effect.mapError(
                    (cause) =>
                        new ClientError(
                            'decode',
                            `The ${area} response has an invalid shape.`,
                            response.status,
                            undefined,
                            cause,
                        ),
                ),
            );
        });

    /** Sends a request whose success answer has no body. */
    const requestNoContent = (
        path: string,
        options: JsonRequestOptions,
    ): Effect.Effect<void, E> =>
        Effect.gen(function* () {
            const response = yield* send(path, options);
            if (!response.ok) return yield* failWithStatus(response);
        });

    return { requestJson, requestNoContent };
}
