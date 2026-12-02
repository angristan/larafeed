import { ChartResponse } from '@shared/http';
import { Clock, Effect, Layer } from 'effect';
import type { Hono } from 'hono';

import { ValidationError } from '../errors';
import { type Auth, apiRoutes, requestLayer } from '../http/route';
import type { ReaderEntryScope } from '../reader/service';
import { Charts } from './service';

const DAY_MS = 24 * 60 * 60_000;
const MAX_DAYS = 366;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/u;
const allowedQueryKeys = new Set([
    'range',
    'feed_id',
    'category_id',
    'start_date',
    'end_date',
]);

export interface ChartRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Charts | Auth, unknown>;
}

export const chartServices = (env: Env) =>
    Charts.layer.pipe(Layer.provideMerge(requestLayer(env)));

export interface ParsedChartQuery {
    readonly startAt: number;
    readonly endAt: number;
    readonly scope: ReaderEntryScope;
}

const parseId = (value: string | null): number | null => {
    if (value === null) return null;
    if (!/^[1-9]\d*$/u.test(value)) throw new ValidationError();
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed)) throw new ValidationError();
    return parsed;
};
const dateString = (timestamp: number): string =>
    new Date(timestamp).toISOString().slice(0, 10);
const parseDate = (value: string | null): number => {
    if (value === null || !DATE_PATTERN.test(value)) {
        throw new ValidationError();
    }
    const parsed = Date.parse(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(parsed) || dateString(parsed) !== value) {
        throw new ValidationError();
    }
    return parsed;
};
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
        return yield* Effect.try({
            try: () => {
                const search = new URL(request.url).searchParams;
                for (const key of search.keys()) {
                    if (
                        !allowedQueryKeys.has(key) ||
                        search.getAll(key).length !== 1
                    ) {
                        throw new ValidationError();
                    }
                }
                const feedId = parseId(search.get('feed_id'));
                const categoryId = parseId(search.get('category_id'));
                if (feedId !== null && categoryId !== null) {
                    throw new ValidationError();
                }
                const scope: ReaderEntryScope =
                    feedId !== null
                        ? { type: 'feed', id: feedId }
                        : categoryId !== null
                          ? { type: 'category', id: categoryId }
                          : { type: 'all' };
                const range = search.get('range') ?? '30';
                const startDate = search.get('start_date');
                const endDate = search.get('end_date');
                if (range === 'custom') {
                    const startAt = parseDate(startDate);
                    const inclusiveEnd = parseDate(endDate);
                    if (inclusiveEnd < startAt || inclusiveEnd > today) {
                        throw new ValidationError();
                    }
                    const endAt = inclusiveEnd + DAY_MS;
                    if ((endAt - startAt) / DAY_MS > MAX_DAYS) {
                        throw new ValidationError();
                    }
                    return { startAt, endAt, scope };
                }
                if (
                    (range !== '30' && range !== '90' && range !== '365') ||
                    startDate !== null ||
                    endDate !== null
                ) {
                    throw new ValidationError();
                }
                return {
                    startAt: today - (Number(range) - 1) * DAY_MS,
                    endAt: today + DAY_MS,
                    scope,
                };
            },
            catch: () => new ValidationError(),
        });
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
