import {
    DesiredArchiveRequest,
    DesiredReadRequest,
    DesiredStarRequest,
    ReaderCategoryListResponse,
    ReaderCountsResponse,
    ReaderEntryDetail,
    ReaderEntryListResponse,
    ReaderFilter,
    ReaderInteractionResponse,
    ReaderOrder,
    ReaderReadThroughListResponse,
    ReaderReadThroughResponse,
    ReaderSubscriptionListResponse,
} from '@shared/http';
import {
    Effect,
    Layer,
    Schema,
    SchemaIssue,
    SchemaTransformation,
} from 'effect';
import type { Hono } from 'hono';

import { ValidationError } from '../errors';
import {
    type Auth,
    apiRoutes,
    EmptyJsonObject,
    requestLayer,
} from '../http/route';
import { decodeCursor } from './entry-list';
import { Reader, type ReaderEntryQuery } from './service';

export interface ReaderRouteDependencies {
    readonly services?: (env: Env) => Layer.Layer<Reader | Auth, unknown>;
}

const readerServices = (env: Env) =>
    Reader.layer({ proxyImages: env.IMAGES_ENABLED === 'true' }).pipe(
        Layer.provideMerge(requestLayer(env)),
    );

const DEFAULT_PAGE_SIZE = 20;

/** A decimal integer from 1 to `maximum`, with no sign or leading zero. */
const PositiveInt = (maximum = Number.MAX_SAFE_INTEGER) =>
    Schema.String.check(Schema.isPattern(/^[1-9]\d*$/u)).pipe(
        Schema.decodeTo(
            Schema.FiniteFromString.check(Schema.isLessThanOrEqualTo(maximum)),
        ),
    );

const Cursor = Schema.String.pipe(
    Schema.decodeTo(
        Schema.Struct({ orderValue: Schema.Number, id: Schema.Number }),
        SchemaTransformation.transformOrFail({
            decode: (text) => {
                const cursor = decodeCursor(text);
                return cursor === null
                    ? Effect.fail(new SchemaIssue.InvalidValue())
                    : Effect.succeed(cursor);
            },
            encode: (cursor) =>
                Effect.succeed(`${cursor.orderValue}:${cursor.id}`),
        }),
    ),
);

const EntryListQuery = Schema.Struct({
    feed_id: Schema.optionalKey(PositiveInt()),
    category_id: Schema.optionalKey(PositiveInt()),
    filter: Schema.optionalKey(ReaderFilter),
    order_by: Schema.optionalKey(ReaderOrder),
    cursor: Schema.optionalKey(Cursor),
    page_size: Schema.optionalKey(PositiveInt(100)),
    // Lower bound on ingestion time, in epoch milliseconds. The reader's
    // new-entry check uses it so the total counts only new entries.
    created_from: Schema.optionalKey(PositiveInt()),
});

export const parseReaderEntryQuery = (
    request: Request,
): Effect.Effect<ReaderEntryQuery, ValidationError> =>
    Effect.gen(function* () {
        const search = new URL(request.url).searchParams;
        const keys = [...search.keys()];
        // Object.fromEntries would keep only the last of a repeated key.
        if (new Set(keys).size !== keys.length) {
            return yield* new ValidationError();
        }
        const query = yield* Schema.decodeUnknownEffect(EntryListQuery, {
            onExcessProperty: 'error',
        })(Object.fromEntries(search)).pipe(
            Effect.mapError(() => new ValidationError()),
        );
        const { feed_id: feedId, category_id: categoryId } = query;
        const orderBy = query.order_by ?? 'published_at';
        if (
            (feedId !== undefined && categoryId !== undefined) ||
            // The range applies to the order column.
            (query.created_from !== undefined && orderBy !== 'created_at')
        ) {
            return yield* new ValidationError();
        }
        return {
            scope:
                feedId !== undefined
                    ? { type: 'feed', id: feedId }
                    : categoryId !== undefined
                      ? { type: 'category', id: categoryId }
                      : { type: 'all' },
            filter: query.filter ?? 'all',
            orderBy,
            cursor: query.cursor ?? null,
            pageSize: query.page_size ?? DEFAULT_PAGE_SIZE,
            ...(query.created_from === undefined
                ? {}
                : { range: { from: query.created_from } }),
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
