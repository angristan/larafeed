import { ChartResponse } from '@shared/http';
import { Clock, Effect, Layer, Schema, SchemaTransformation } from 'effect';
import type { Hono } from 'hono';

import { ValidationError } from '../errors';
import { decodeSearchParams, PositiveInt } from '../http/query';
import { type Auth, apiRoutes, requestLayer } from '../http/route';
import { entryScopeOf } from '../reader/entry-list';
import type { ReaderEntryScope } from '../reader/service';
import { Charts } from './service';

const DAY_MS = 24 * 60 * 60_000;
const MAX_DAYS = 366;

export interface ChartRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Charts | Auth, unknown>;
}

const chartServices = (env: Env) =>
    Charts.layer.pipe(Layer.provideMerge(requestLayer(env)));

export interface ParsedChartQuery {
    readonly startAt: number;
    readonly endAt: number;
    readonly scope: ReaderEntryScope;
}

const dateString = (timestamp: number): string =>
    new Date(timestamp).toISOString().slice(0, 10);

/** A calendar date such as 2026-07-01, decoded to its UTC midnight. */
const UtcDate = Schema.String.check(
    Schema.makeFilter((value: string) => {
        if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return false;
        // Date.parse accepts days past the end of the month; the round trip
        // rejects them.
        const parsed = Date.parse(`${value}T00:00:00.000Z`);
        return Number.isFinite(parsed) && dateString(parsed) === value;
    }),
).pipe(
    Schema.decodeTo(
        Schema.Number,
        SchemaTransformation.transform({
            decode: (value) => Date.parse(`${value}T00:00:00.000Z`),
            encode: dateString,
        }),
    ),
);

const ChartQuery = Schema.Struct({
    range: Schema.optionalKey(Schema.Literals(['30', '90', '365', 'custom'])),
    feed_id: Schema.optionalKey(PositiveInt()),
    category_id: Schema.optionalKey(PositiveInt()),
    start_date: Schema.optionalKey(UtcDate),
    end_date: Schema.optionalKey(UtcDate),
});

const utcToday = (now: number): number => {
    const value = new Date(now);
    return Date.UTC(
        value.getUTCFullYear(),
        value.getUTCMonth(),
        value.getUTCDate(),
    );
};

/** The chart window and scope, relative to today (UTC) on the Clock. */
export const parseChartQuery = (
    request: Request,
): Effect.Effect<ParsedChartQuery, ValidationError> =>
    Effect.gen(function* () {
        const today = utcToday(yield* Clock.currentTimeMillis);
        const query = yield* decodeSearchParams(request, ChartQuery);
        const scope = entryScopeOf({
            feedId: query.feed_id,
            categoryId: query.category_id,
        });
        if (scope === null) return yield* new ValidationError();

        const range = query.range ?? '30';
        const { start_date: startAt, end_date: inclusiveEnd } = query;
        if (range !== 'custom') {
            if (startAt !== undefined || inclusiveEnd !== undefined) {
                return yield* new ValidationError();
            }
            return {
                startAt: today - (Number(range) - 1) * DAY_MS,
                endAt: today + DAY_MS,
                scope,
            };
        }
        if (
            startAt === undefined ||
            inclusiveEnd === undefined ||
            inclusiveEnd < startAt ||
            inclusiveEnd > today
        ) {
            return yield* new ValidationError();
        }
        const endAt = inclusiveEnd + DAY_MS;
        if ((endAt - startAt) / DAY_MS > MAX_DAYS) {
            return yield* new ValidationError();
        }
        return { startAt, endAt, scope };
    });

export const registerChartRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: ChartRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? chartServices,
        maxBodyBytes: 0,
        failure: (error) =>
            error instanceof ValidationError
                ? {
                      code: 'validation_error',
                      message: 'Invalid chart query',
                      status: 400,
                  }
                : undefined,
    });

    route.get(
        '/api/charts',
        { response: ChartResponse },
        ({ request, session }) =>
            Effect.gen(function* () {
                const query = yield* parseChartQuery(request);
                const charts = yield* Charts;
                return yield* charts.getCharts({
                    userId: session.user.id,
                    ...query,
                });
            }),
    );

    return app;
};
