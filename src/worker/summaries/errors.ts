import { Schema } from 'effect';

export class SummaryConfigError extends Schema.TaggedError<SummaryConfigError>()(
    'SummaryConfigError',
    {},
) {}

/** The entry has no stored content, so there is nothing to summarize. */
export class SummaryContentUnavailable extends Schema.TaggedError<SummaryContentUnavailable>()(
    'SummaryContentUnavailable',
    {},
) {}

export class SummaryFeatureDisabled extends Schema.TaggedError<SummaryFeatureDisabled>()(
    'SummaryFeatureDisabled',
    {},
) {}

export class SummaryGenerationInProgress extends Schema.TaggedError<SummaryGenerationInProgress>()(
    'SummaryGenerationInProgress',
    {},
) {}

export class SummaryContentChanged extends Schema.TaggedError<SummaryContentChanged>()(
    'SummaryContentChanged',
    {},
) {}

export const SummaryProviderFailureKind = Schema.Literals([
    'transport',
    'timeout',
    'rate_limited',
    'unavailable',
    'rejected',
    'invalid_response',
    'output_too_large',
]);
export type SummaryProviderFailureKind = typeof SummaryProviderFailureKind.Type;

export class SummaryProviderError extends Schema.TaggedError<SummaryProviderError>()(
    'SummaryProviderError',
    {
        kind: SummaryProviderFailureKind,
        status: Schema.optional(Schema.Int),
    },
) {}
