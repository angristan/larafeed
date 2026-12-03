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

/** An item failed in a way a later attempt may fix. */
export class OpmlItemRetryable extends Schema.TaggedError<OpmlItemRetryable>()(
    'OpmlItemRetryable',
    { errorClass: Schema.String, reason: Schema.String },
) {
    override get message() {
        return `${this.errorClass}: ${this.reason}`;
    }
}
