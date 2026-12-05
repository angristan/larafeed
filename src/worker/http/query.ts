import { Effect, Schema } from 'effect';

import { ValidationError } from '../errors';

/** A decimal integer from 1 to `maximum`, with no sign or leading zero. */
export const PositiveInt = (maximum = Number.MAX_SAFE_INTEGER) =>
    Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)).pipe(
        Schema.decodeTo(
            Schema.FiniteFromString.check(Schema.isLessThanOrEqualTo(maximum)),
        ),
    );

/**
 * Decodes the query string of `request` with `schema`. A repeated or
 * unknown key fails, like any value the schema rejects.
 */
export const decodeSearchParams = <S extends Schema.ConstraintDecoder<unknown>>(
    request: Request,
    schema: S,
): Effect.Effect<S['Type'], ValidationError> => {
    const search = new URL(request.url).searchParams;
    const keys = [...search.keys()];
    // Object.fromEntries would keep only the last of a repeated key.
    if (new Set(keys).size !== keys.length) {
        return Effect.fail(new ValidationError());
    }
    return Schema.decodeUnknownEffect(schema, { onExcessProperty: 'error' })(
        Object.fromEntries(search),
    ).pipe(Effect.mapError(() => new ValidationError()));
};
