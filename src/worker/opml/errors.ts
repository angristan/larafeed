import { Schema } from 'effect';

/** The OPML document or one of its feed URLs is not acceptable. */
export class OpmlValidationError extends Schema.TaggedError<OpmlValidationError>()(
    'OpmlValidationError',
    { reason: Schema.String },
) {
    override get message() {
        return `Invalid OPML: ${this.reason}`;
    }
}

export class OpmlFeatureDisabled extends Schema.TaggedError<OpmlFeatureDisabled>()(
    'OpmlFeatureDisabled',
    {},
) {}

/** Another consumer took over the item's job lease. */
export class OpmlLeaseLostError extends Schema.TaggedError<OpmlLeaseLostError>()(
    'OpmlLeaseLostError',
    { operationId: Schema.String },
) {}
