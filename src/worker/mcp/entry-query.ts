import { Effect, Schema } from 'effect';

import type { ReaderEntryScope } from '../reader/service';
import { described, SafeId } from './schema';
import { ToolInputError } from './tool';

export const DEFAULT_PAGE_SIZE = 20;
export const DEFAULT_EXCERPT_CHARS = 200;
const CURSOR_PATTERN = /^(\d{1,15}):(\d{1,15})$/u;

// Descriptions state only what the schema cannot: meaning and defaults.
export const scopeFields = {
    feedId: Schema.optionalKey(SafeId),
    categoryId: described(SafeId, 'Not with feedId.'),
};
export const rangeFields = {
    since: described(
        Schema.String,
        'ISO 8601 date or time, inclusive. UTC without a zone.',
    ),
    until: described(Schema.String, 'ISO 8601, exclusive.'),
};

/** Parses an ISO 8601 date or date-time into epoch milliseconds. */
const parseInstant = (
    field: 'since' | 'until',
    value: string | undefined,
): Effect.Effect<number | undefined, ToolInputError> => {
    if (value === undefined) return Effect.succeed(undefined);
    // Without a zone, Date.parse reads date-times as local time. Workers run
    // in UTC; append Z so the meaning does not depend on that.
    const normalized = /^\d{4}-\d{2}-\d{2}T[^Zz+-]*$/u.test(value)
        ? `${value}Z`
        : value;
    const parsed = /^\d{4}-\d{2}-\d{2}/u.test(normalized)
        ? Date.parse(normalized)
        : Number.NaN;
    return Number.isFinite(parsed)
        ? Effect.succeed(parsed)
        : Effect.fail(
              new ToolInputError({
                  message: `Invalid ${field}. Use an ISO 8601 date or date-time, e.g. 2026-10-12 or 2026-10-12T08:00:00Z.`,
              }),
          );
};

export const parseCursor = (
    value: string | undefined,
): Effect.Effect<{ orderValue: number; id: number } | null, ToolInputError> => {
    if (value === undefined) return Effect.succeed(null);
    const match = CURSOR_PATTERN.exec(value);
    if (match === null) {
        return Effect.fail(
            new ToolInputError({
                message: 'Invalid cursor. Pass nextCursor exactly as returned.',
            }),
        );
    }
    return Effect.succeed({
        orderValue: Number(match[1]),
        id: Number(match[2]),
    });
};

export const entryScope = (input: {
    readonly feedId?: number;
    readonly categoryId?: number;
}): Effect.Effect<ReaderEntryScope, ToolInputError> => {
    if (input.feedId !== undefined && input.categoryId !== undefined) {
        return Effect.fail(
            new ToolInputError({
                message: 'Pass feedId or categoryId, not both.',
            }),
        );
    }
    return Effect.succeed(
        input.feedId !== undefined
            ? { type: 'feed', id: input.feedId }
            : input.categoryId !== undefined
              ? { type: 'category', id: input.categoryId }
              : { type: 'all' },
    );
};

export const dateRange = (input: {
    readonly since?: string;
    readonly until?: string;
}) =>
    Effect.gen(function* () {
        const from = yield* parseInstant('since', input.since);
        const to = yield* parseInstant('until', input.until);
        if (from !== undefined && to !== undefined && from >= to) {
            return yield* new ToolInputError({
                message: 'since must be earlier than until.',
            });
        }
        return {
            ...(from === undefined ? {} : { from }),
            ...(to === undefined ? {} : { to }),
        };
    });
