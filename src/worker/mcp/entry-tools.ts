import { ReaderFilter, ReaderOrder } from '@shared/schemas/reader';
import { Effect, Schema } from 'effect';

import { SearchQueryError, toFtsQuery } from '../search/query';
import { excerptsFor, loadEntry, renderEntry } from './entries';
import {
    DEFAULT_EXCERPT_CHARS,
    DEFAULT_PAGE_SIZE,
    dateRange,
    entryScope,
    parseCursor,
    rangeFields,
    scopeFields,
} from './entry-query';
import { entryLine, lines } from './format';
import { described, intBetween, SafeId, toolInput } from './schema';
import {
    iso,
    jsonResult,
    readOnly,
    runTool,
    type ToolContext,
    ToolInputError,
    textResult,
    writeScopes,
    writes,
} from './tool';

// Updating one entry's read, starred, and archived state can take 12 D1
// statements. 50 entries stay under D1's 1,000 queries per invocation, with
// room for the token and connection checks.
export const MAX_UPDATE_IDS = 50;
const MAX_READ_IDS = 20;
const SINGLE_ENTRY_CHARS = 20_000;
const BATCH_ENTRY_CHARS = 4_000;
// Caps one get_entries result at about 200,000 characters of bodies.
const MAX_TOTAL_CHARS = 200_000;

const LIST_DEFAULTS = {
    filter: 'unread',
    orderBy: 'published_at',
    limit: DEFAULT_PAGE_SIZE,
    excerptChars: DEFAULT_EXCERPT_CHARS,
} as const;
const SEARCH_DEFAULTS = { filter: 'all', limit: 10 } as const;
const GET_DEFAULTS = { format: 'text' } as const;

const ListEntriesInput = toolInput(
    Schema.Struct({
        filter: described(
            ReaderFilter,
            `Default ${LIST_DEFAULTS.filter}. favorites = starred.`,
        ),
        ...scopeFields,
        orderBy: described(
            ReaderOrder,
            `Default ${LIST_DEFAULTS.orderBy}; created_at is fetch time. since/until use it too.`,
        ),
        ...rangeFields,
        cursor: described(Schema.String, 'nextCursor of the previous page.'),
        limit: described(intBetween(1, 100), `Default ${LIST_DEFAULTS.limit}.`),
        excerptChars: described(
            intBetween(0, 1_000),
            `Default ${LIST_DEFAULTS.excerptChars}; 0 omits.`,
        ),
    }),
);

const SearchEntriesInput = toolInput(
    Schema.Struct({
        query: Schema.String.check(Schema.isBetweenLength(1, 500)).annotate({
            description:
                'All words must match. Also "phrase", prefix*, a OR b, -excluded.',
        }),
        filter: described(ReaderFilter, `Default ${SEARCH_DEFAULTS.filter}.`),
        ...scopeFields,
        ...rangeFields,
        limit: described(
            intBetween(1, 50),
            `Default ${SEARCH_DEFAULTS.limit}.`,
        ),
        offset: described(
            intBetween(0, 500),
            'nextOffset of the previous page.',
        ),
    }),
);

const GetEntriesInput = toolInput(
    Schema.Struct({
        entryIds: Schema.Array(SafeId).check(
            Schema.isMinLength(1),
            Schema.isMaxLength(MAX_READ_IDS),
        ),
        format: described(
            Schema.Literals(['text', 'html']),
            `Default ${GET_DEFAULTS.format}.`,
        ),
        fullContent: described(
            Schema.Boolean,
            'Fetch the article from its website, for feeds with only a teaser.',
        ),
        maxChars: described(
            intBetween(500, 100_000),
            `Per entry. Default ${SINGLE_ENTRY_CHARS} for one entry, ${BATCH_ENTRY_CHARS} for several.`,
        ),
    }),
);

const UpdateEntriesInput = toolInput(
    Schema.Struct({
        entryIds: Schema.optionalKey(
            Schema.Array(SafeId).check(
                Schema.isMinLength(1),
                Schema.isMaxLength(MAX_UPDATE_IDS),
            ),
        ),
        feedId: described(
            SafeId,
            'Instead of entryIds: every entry in the feed. Only with read: true.',
        ),
        read: Schema.optionalKey(Schema.Boolean),
        starred: Schema.optionalKey(Schema.Boolean),
        archived: Schema.optionalKey(Schema.Boolean),
    }),
);

export const registerListEntries = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { reader } = services;
    server.registerTool(
        'list_entries',
        {
            description: 'Entries, newest first, with excerpts.',
            inputSchema: ListEntriesInput,
            annotations: readOnly,
        },
        (input) =>
            runTool(
                'list_entries',
                Effect.gen(function* () {
                    const page = yield* reader.listEntries(userId, {
                        scope: yield* entryScope(input),
                        filter: input.filter ?? LIST_DEFAULTS.filter,
                        orderBy: input.orderBy ?? LIST_DEFAULTS.orderBy,
                        cursor: yield* parseCursor(input.cursor),
                        pageSize: input.limit ?? LIST_DEFAULTS.limit,
                        range: yield* dateRange(input),
                    });
                    const excerptChars =
                        input.excerptChars ?? LIST_DEFAULTS.excerptChars;
                    const excerpts = yield* excerptsFor(
                        services,
                        userId,
                        page.entries.map((entry) => entry.id),
                        excerptChars,
                    );
                    const entries = page.entries.map((entry) => ({
                        ...entry,
                        feed: entry.customFeedName ?? entry.feedName,
                        excerpt: excerpts.get(entry.id),
                    }));
                    return textResult(
                        lines(
                            `${page.total} entries${page.nextCursor === null ? '' : ` · next cursor ${page.nextCursor}`}`,
                            ...entries.map((entry) =>
                                entryLine(entry, entry.excerpt),
                            ),
                        ),
                        {
                            total: page.total,
                            nextCursor: page.nextCursor,
                            entries: entries.map((entry) => ({
                                id: entry.id,
                                title: entry.title,
                                url: entry.url,
                                author: entry.author,
                                feedId: entry.feedId,
                                feed: entry.feed,
                                publishedAt: iso(entry.publishedAt),
                                read: entry.read,
                                starred: entry.starred,
                                archived: entry.archived,
                                ...(excerptChars === 0
                                    ? {}
                                    : { excerpt: entry.excerpt ?? '' }),
                            })),
                        },
                    );
                }),
            ),
    );
};

export const registerSearchEntries = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { reader } = services;
    server.registerTool(
        'search_entries',
        {
            description:
                'Full-text search of titles, authors, and article text; best matches first, snippets with **matches**. New entries appear within minutes.',
            inputSchema: SearchEntriesInput,
            annotations: readOnly,
        },
        (input) =>
            runTool(
                'search_entries',
                Effect.gen(function* () {
                    const match = yield* Effect.try({
                        try: () => toFtsQuery(input.query),
                        catch: (error) =>
                            new ToolInputError({
                                message:
                                    error instanceof SearchQueryError
                                        ? error.message
                                        : 'Invalid search query.',
                            }),
                    });
                    const limit = input.limit ?? SEARCH_DEFAULTS.limit;
                    const offset = input.offset ?? 0;
                    const page = yield* reader.searchEntries(userId, {
                        match,
                        scope: yield* entryScope(input),
                        filter: input.filter ?? SEARCH_DEFAULTS.filter,
                        range: yield* dateRange(input),
                        limit,
                        offset,
                    });
                    const nextOffset = page.hasMore ? offset + limit : null;
                    const results = page.results.map((entry) => ({
                        ...entry,
                        feed: entry.customFeedName ?? entry.feedName,
                    }));
                    return textResult(
                        lines(
                            `${results.length} results${nextOffset === null ? '' : ` · next offset ${nextOffset}`}`,
                            ...results.map((entry) =>
                                entryLine(entry, entry.snippet),
                            ),
                        ),
                        {
                            results: results.map((entry) => ({
                                id: entry.id,
                                title: entry.title,
                                url: entry.url,
                                feedId: entry.feedId,
                                feed: entry.feed,
                                publishedAt: iso(entry.publishedAt),
                                read: entry.read,
                                starred: entry.starred,
                                snippet: entry.snippet,
                            })),
                            nextOffset,
                        },
                    );
                }),
            ),
    );
};

export const registerGetEntries = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    server.registerTool(
        'get_entries',
        {
            description:
                'Reads entries with their content. Does not mark them read.',
            inputSchema: GetEntriesInput,
            // fullContent fetches the article's web page.
            annotations: { readOnlyHint: true, openWorldHint: true },
        },
        (input) =>
            runTool(
                'get_entries',
                Effect.gen(function* () {
                    const ids = [...new Set(input.entryIds)];
                    const requested =
                        input.maxChars ??
                        (ids.length === 1
                            ? SINGLE_ENTRY_CHARS
                            : BATCH_ENTRY_CHARS);
                    const options = {
                        format: input.format ?? GET_DEFAULTS.format,
                        maxChars: Math.min(
                            requested,
                            Math.floor(MAX_TOTAL_CHARS / ids.length),
                        ),
                        fullContent: input.fullContent ?? false,
                    } as const;
                    const loaded = yield* Effect.forEach(
                        ids,
                        (entryId) =>
                            loadEntry(services, userId, entryId, options).pipe(
                                Effect.map((entry) => ({ entryId, entry })),
                                Effect.catchTag('NotFound', () =>
                                    Effect.succeed({ entryId, entry: null }),
                                ),
                            ),
                        // Article fetches go to different websites; a few in
                        // parallel keep the call fast without a burst.
                        { concurrency: 4 },
                    );
                    const entries = loaded.flatMap(({ entry }) =>
                        entry === null ? [] : [entry],
                    );
                    const notFound = loaded.flatMap(({ entryId, entry }) =>
                        entry === null ? [entryId] : [],
                    );
                    return textResult(
                        [
                            ...entries.map(renderEntry),
                            ...(notFound.length === 0
                                ? []
                                : [`Not found: ${notFound.join(', ')}`]),
                        ].join('\n\n---\n\n'),
                        { entries, notFound },
                    );
                }),
            ),
    );
};

export const registerUpdateEntries = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { reader } = services;
    server.registerTool(
        'update_entries',
        {
            description:
                'Sets read, starred, or archived on entries, or marks a whole feed read.',
            inputSchema: UpdateEntriesInput,
            annotations: writes,
            scopeChallenge: writeScopes,
        },
        (input) =>
            runTool(
                'update_entries',
                Effect.gen(function* () {
                    if (input.feedId !== undefined) {
                        if (
                            input.entryIds !== undefined ||
                            input.read !== true ||
                            input.starred !== undefined ||
                            input.archived !== undefined
                        ) {
                            return yield* new ToolInputError({
                                message:
                                    'With feedId, pass only read: true (no entryIds, starred, or archived).',
                            });
                        }
                        const result = yield* reader.advanceReadThrough(
                            userId,
                            input.feedId,
                        );
                        return jsonResult({
                            feedId: result.feedId,
                            read: true,
                        });
                    }
                    if (input.entryIds === undefined) {
                        return yield* new ToolInputError({
                            message: 'Pass entryIds or feedId.',
                        });
                    }
                    if (
                        input.read === undefined &&
                        input.starred === undefined &&
                        input.archived === undefined
                    ) {
                        return yield* new ToolInputError({
                            message:
                                'Set at least one of read, starred, or archived.',
                        });
                    }
                    const result = yield* reader.updateEntries(
                        userId,
                        input.entryIds,
                        {
                            ...(input.read === undefined
                                ? {}
                                : { read: input.read }),
                            ...(input.starred === undefined
                                ? {}
                                : { starred: input.starred }),
                            ...(input.archived === undefined
                                ? {}
                                : { archived: input.archived }),
                        },
                    );
                    const updated = result.updated.map((state) => ({
                        id: state.entryId,
                        read: state.read,
                        starred: state.starred,
                        archived: state.archived,
                    }));
                    const { notFound } = result;
                    return jsonResult({ updated, notFound });
                }),
            ),
    );
};
