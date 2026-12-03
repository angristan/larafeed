import { ChartResponse } from '@shared/http';
import type { ChartRange } from '@shared/schemas/charts';
import { Effect } from 'effect';

import { ApiClientError, jsonClient } from './jsonClient';

export type ChartData = typeof ChartResponse.Type;

export interface ChartRequest {
    readonly range: ChartRange;
    readonly feedId: number | null;
    readonly categoryId: number | null;
    readonly startDate: string | null;
    readonly endDate: string | null;
}

export class ChartClientError extends ApiClientError {
    readonly _tag = 'ChartClientError';
    override readonly name = 'ChartClientError';
}

const { requestJson } = jsonClient('chart', ChartClientError);

export const getCharts = Effect.fn('ChartClient.getCharts')(
    (input: ChartRequest) => {
        const query = new URLSearchParams({ range: input.range });
        if (input.feedId !== null) {
            query.set('feed_id', String(input.feedId));
        } else if (input.categoryId !== null) {
            query.set('category_id', String(input.categoryId));
        }
        if (
            input.range === 'custom' &&
            input.startDate !== null &&
            input.endDate !== null
        ) {
            query.set('start_date', input.startDate);
            query.set('end_date', input.endDate);
        }
        return requestJson(`/api/charts?${query.toString()}`, ChartResponse);
    },
);
