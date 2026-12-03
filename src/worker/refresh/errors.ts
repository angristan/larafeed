import { Schema } from 'effect';

export class ManualRefreshCooldownError extends Schema.TaggedError<ManualRefreshCooldownError>()(
    'ManualRefreshCooldownError',
    { feedId: Schema.Number, retryAt: Schema.Number },
) {}

/**
 * A subscriber changed their filter while the refresh ran, so the entries
 * it filtered are out of date. Running the refresh again fixes it.
 */
export class RefreshFiltersChangedError extends Schema.TaggedError<RefreshFiltersChangedError>()(
    'RefreshFiltersChangedError',
    { feedId: Schema.Number },
) {}
