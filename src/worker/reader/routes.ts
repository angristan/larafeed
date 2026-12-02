import {
    DesiredArchiveRequest,
    DesiredReadRequest,
    DesiredStarRequest,
    ReaderCategoryListResponse,
    ReaderCountsResponse,
    ReaderEntryDetail,
    ReaderEntryListResponse,
    ReaderInteractionResponse,
    ReaderReadThroughListResponse,
    ReaderReadThroughResponse,
    ReaderSubscriptionListResponse,
} from '@shared/http';
import { Effect, Layer, Schema } from 'effect';
import type { Hono } from 'hono';

import { ValidationError } from '../errors';
import { type Auth, apiRoutes, requestLayer } from '../http/route';
import {
    Reader,
    type ReaderEntryQuery,
    type ReaderEntryScope,
} from './service';

const EmptyJsonObject = Schema.Struct({});
const DEFAULT_PAGE_SIZE = 20;
const CURSOR_PATTERN = /^(\d{1,15}):(\d{1,15})$/u;
const allowedQueryKeys = new Set([
    'feed_id',
    'category_id',
    'filter',
    'order_by',
    'cursor',
    'page_size',
    'created_from',
]);

export interface ReaderRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Reader | Auth, unknown>;
}

export const readerServices = (env: Env) =>
    Reader.layer({ proxyImages: env.IMAGES_ENABLED === 'true' }).pipe(
        Layer.provideMerge(requestLayer(env)),
    );

const parsePositiveInt = (
    value: string | null,
    maximum: number,
): Effect.Effect<number, ValidationError> => {
    if (value === null || !/^[1-9]\d*$/.test(value)) {
        return Effect.fail(new ValidationError());
    }
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed <= maximum
        ? Effect.succeed(parsed)
        : Effect.fail(new ValidationError());
};

export const parseReaderEntryQuery = (
    request: Request,
): Effect.Effect<ReaderEntryQuery, ValidationError> =>
    Effect.gen(function* () {
        const search = new URL(request.url).searchParams;
        for (const key of search.keys()) {
            if (!allowedQueryKeys.has(key) || search.getAll(key).length !== 1) {
                return yield* new ValidationError();
            }
        }

        const feedValue = search.get('feed_id');
        const categoryValue = search.get('category_id');
        if (feedValue !== null && categoryValue !== null) {
            return yield* new ValidationError();
        }

        let scope: ReaderEntryScope = { type: 'all' };
        if (feedValue !== null) {
            scope = {
                type: 'feed',
                id: yield* parsePositiveInt(feedValue, Number.MAX_SAFE_INTEGER),
            };
        } else if (categoryValue !== null) {
            scope = {
                type: 'category',
                id: yield* parsePositiveInt(
                    categoryValue,
                    Number.MAX_SAFE_INTEGER,
                ),
            };
        }

        const filter = search.get('filter') ?? 'all';
        if (
            filter !== 'all' &&
            filter !== 'unread' &&
            filter !== 'read' &&
            filter !== 'favorites'
        ) {
            return yield* new ValidationError();
        }

        const orderBy = search.get('order_by') ?? 'published_at';
        if (orderBy !== 'published_at' && orderBy !== 'created_at') {
            return yield* new ValidationError();
        }

        const cursorValue = search.get('cursor');
        let cursor: ReaderEntryQuery['cursor'] = null;
        if (cursorValue !== null) {
            const match = CURSOR_PATTERN.exec(cursorValue);
            if (match === null) return yield* new ValidationError();
            const orderValue = Number(match[1]);
            const id = Number(match[2]);
            if (
                !Number.isSafeInteger(orderValue) ||
                !Number.isSafeInteger(id)
            ) {
                return yield* new ValidationError();
            }
            cursor = { orderValue, id };
        }
        const pageSizeValue = search.get('page_size');
        const pageSize =
            pageSizeValue === null
                ? DEFAULT_PAGE_SIZE
                : yield* parsePositiveInt(pageSizeValue, 100);

        // Lower bound on ingestion time, in epoch milliseconds. The reader's
        // new-entry check uses it so the total counts only new entries
        // instead of the whole scope. The range applies to the order column.
        const createdFromValue = search.get('created_from');
        if (createdFromValue === null) {
            return { scope, filter, orderBy, cursor, pageSize };
        }
        if (orderBy !== 'created_at') return yield* new ValidationError();
        const createdFrom = yield* parsePositiveInt(
            createdFromValue,
            Number.MAX_SAFE_INTEGER,
        );
        return {
            scope,
            filter,
            orderBy,
            cursor,
            pageSize,
            range: { from: createdFrom },
        };
    });

export const registerReaderRoutes = (
    app: Hono<{ Bindings: Env }>,
    dependencies: ReaderRouteDependencies = {},
): Hono<{ Bindings: Env }> => {
    const route = apiRoutes({
        app,
        services: dependencies.services ?? readerServices,
        maxBodyBytes: 16 * 1_024,
    });

    route.get(
        '/api/categories',
        { response: ReaderCategoryListResponse },
        ({ session }) =>
            Reader.use((reader) => reader.listCategories(session.user.id)),
    );

    route.get(
        '/api/subscriptions',
        { response: ReaderSubscriptionListResponse },
        ({ session }) =>
            Reader.use((reader) => reader.listSubscriptions(session.user.id)),
    );

    route.get(
        '/api/entries/counts',
        { response: ReaderCountsResponse },
        ({ session }) =>
            Reader.use((reader) => reader.getCounts(session.user.id)),
    );

    route.get(
        '/api/entries',
        { response: ReaderEntryListResponse },
        ({ request, session }) =>
            Effect.gen(function* () {
                const query = yield* parseReaderEntryQuery(request);
                const reader = yield* Reader;
                return yield* reader.listEntryPage(session.user.id, query);
            }),
    );

    route.get(
        '/api/entries/:id',
        { ids: ['id'], response: ReaderEntryDetail },
        ({ session, ids }) =>
            Reader.use((reader) => reader.findEntry(session.user.id, ids.id)),
    );

    route.put(
        '/api/entries/:id/read',
        {
            ids: ['id'],
            body: DesiredReadRequest,
            response: ReaderInteractionResponse,
        },
        ({ session, ids, body }) =>
            Reader.use((reader) =>
                reader.setRead(session.user.id, ids.id, body.read),
            ),
    );

    route.put(
        '/api/entries/:id/star',
        {
            ids: ['id'],
            body: DesiredStarRequest,
            response: ReaderInteractionResponse,
        },
        ({ session, ids, body }) =>
            Reader.use((reader) =>
                reader.setStarred(session.user.id, ids.id, body.starred),
            ),
    );

    route.put(
        '/api/entries/:id/archive',
        {
            ids: ['id'],
            body: DesiredArchiveRequest,
            response: ReaderInteractionResponse,
        },
        ({ session, ids, body }) =>
            Reader.use((reader) =>
                reader.setArchived(session.user.id, ids.id, body.archived),
            ),
    );

    route.put(
        '/api/subscriptions/:feedId/read-through',
        {
            ids: ['feedId'],
            body: EmptyJsonObject,
            response: ReaderReadThroughResponse,
        },
        ({ session, ids }) =>
            Reader.use((reader) =>
                reader.advanceReadThrough(session.user.id, ids.feedId),
            ),
    );

    // Marks every feed of a category, or of the library, as read in one
    // request instead of one request per feed.
    route.put(
        '/api/categories/:categoryId/read-through',
        {
            ids: ['categoryId'],
            body: EmptyJsonObject,
            response: ReaderReadThroughListResponse,
        },
        ({ session, ids }) =>
            Reader.use((reader) =>
                reader.advanceReadThroughScope(session.user.id, {
                    type: 'category',
                    id: ids.categoryId,
                }),
            ).pipe(Effect.map((subscriptions) => ({ subscriptions }))),
    );

    route.put(
        '/api/subscriptions/read-through',
        { body: EmptyJsonObject, response: ReaderReadThroughListResponse },
        ({ session }) =>
            Reader.use((reader) =>
                reader.advanceReadThroughScope(session.user.id, {
                    type: 'all',
                }),
            ).pipe(Effect.map((subscriptions) => ({ subscriptions }))),
    );

    return app;
};
