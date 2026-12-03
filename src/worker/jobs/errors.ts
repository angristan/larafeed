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
