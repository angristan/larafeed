import { Schema } from 'effect';

/** The job's lease expired or passed to another worker. */
export class RefreshLeaseLostError extends Schema.TaggedError<RefreshLeaseLostError>()(
    'RefreshLeaseLostError',
    { operationId: Schema.String },
) {}

export class RefreshAlreadyActiveError extends Schema.TaggedError<RefreshAlreadyActiveError>()(
    'RefreshAlreadyActiveError',
    { feedId: Schema.Number },
) {}

export class ManualRefreshCooldownError extends Schema.TaggedError<ManualRefreshCooldownError>()(
    'ManualRefreshCooldownError',
    { feedId: Schema.Number, retryAt: Schema.Number },
) {}

// The favicon job repository still throws these two. New code uses the
// shared StorageError and InvariantError.
export class JobStorageError extends Error {
    readonly _tag = 'JobStorageError';
    readonly operation: string;

    constructor(operation: string, cause: unknown) {
        super(`Job storage operation failed: ${operation}`, { cause });
        this.name = 'JobStorageError';
        this.operation = operation;
    }
}

export class JobInvariantError extends Error {
    readonly _tag = 'JobInvariantError';
    readonly operation: string;

    constructor(operation: string, message: string) {
        super(`Job invariant failed during ${operation}: ${message}`);
        this.name = 'JobInvariantError';
        this.operation = operation;
    }
}
