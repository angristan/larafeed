import { Schema } from 'effect';

/** The request is invalid; `field` names the input to fix. */
export class AccountValidationError extends Schema.TaggedError<AccountValidationError>()(
    'AccountValidationError',
    {
        field: Schema.optionalKey(
            Schema.Literals(['email', 'displayName', 'confirmation']),
        ),
    },
) {}

/** The account changed or does not allow the action. */
export class AccountConflict extends Schema.TaggedError<AccountConflict>()(
    'AccountConflict',
    { field: Schema.optionalKey(Schema.Literal('email')) },
) {}

export class AccountFreshAuthenticationRequired extends Schema.TaggedError<AccountFreshAuthenticationRequired>()(
    'AccountFreshAuthenticationRequired',
    {},
) {}
