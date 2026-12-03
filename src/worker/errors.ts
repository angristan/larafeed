import { Schema } from 'effect';

/** The request is malformed: bad path, query, or body. */
export class ValidationError extends Schema.TaggedError<ValidationError>()(
    'ValidationError',
    {},
) {}

/** The resource does not exist or belongs to another user. */
export class NotFound extends Schema.TaggedError<NotFound>()('NotFound', {}) {}

export class RateLimited extends Schema.TaggedError<RateLimited>()(
    'RateLimited',
    {},
) {}

/** D1 or another binding failed; the request can be retried. */
export class StorageError extends Schema.TaggedError<StorageError>()(
    'StorageError',
    { cause: Schema.Defect() },
) {}

/** The stored data broke an assumption the code relies on. */
export class InvariantError extends Schema.TaggedError<InvariantError>()(
    'InvariantError',
    { operation: Schema.String },
) {}

/** The `_tag` of a tagged error, or undefined for anything else. */
export const errorTag = (error: unknown): string | undefined => {
    if (typeof error !== 'object' || error === null) return undefined;
    const tag = Reflect.get(error, '_tag');
    return typeof tag === 'string' ? tag : undefined;
};
