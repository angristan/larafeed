import {
    and,
    count,
    eq,
    exists,
    inArray,
    isNotNull,
    isNull,
    lt,
    notExists,
    sql,
} from 'drizzle-orm';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database, insertRow, NULL, statement, value } from '../db/database';
import {
    chartDailyRefreshes,
    entries,
    feedIdSequence,
    feedRefreshes,
    feedSubscriptions,
    feeds,
    opmlImportItems,
    opmlImports,
    subscriptionCategories,
} from '../db/schema';
import { InvariantError } from '../errors';
import type { ProcessedRefreshEntry } from '../refresh/types';
import {
    firstRefreshEntriesApplied,
    isFirstRefresh,
    makeFirstRefreshEntries,
    newFeedRow,
} from '../subscriptions/first-refresh';
import {
    MAX_FLATTENED_CATEGORY_LENGTH,
    MAX_IMPORT_ERRORS,
    MAX_RECENT_IMPORTS,
    type ParsedOpmlItem,
} from './types';

const MAX_ERROR_CLASS_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 512;
const CREATE_CHUNK_SIZE = 20;

const imports = opmlImports;
const items = opmlImportItems;
const c = subscriptionCategories;
const f = feeds;
const fs = feedSubscriptions;
const fr = feedRefreshes;
const i = alias(opmlImportItems, 'i');
const e = alias(entries, 'e');
const prior = alias(feedRefreshes, 'prior');

const one = sql`1`;

/**
 * A constant written into the SQL instead of bound. SQLite uses a partial
 * index, such as `opml_imports_active`, only when the query's own text
 * implies the index's WHERE clause; a bound value does not.
 */
const constant = (text: string) => sql.raw(`'${text}'`);
const isOneOf = (column: SQLiteColumn, states: readonly string[]) =>
    inArray(column, states.map(constant));

const boundedText = (text: string, maximum: number) =>
    (text.trim() || 'unknown').slice(0, maximum);
/** The rows a statement changed, triggers included. */
const changes = (result: unknown) => (result as D1Result).meta.changes;
const invalid = (operation: string) => new InvariantError({ operation });

export const flattenCategoryPath = (path: readonly string[]): string => {
    const flattened = path
        .map((part) => part.replace(/\s+/gu, ' ').trim())
        .filter((part) => part !== '')
        .join(' / ');
    return (flattened || 'Uncategorized').slice(
        0,
        MAX_FLATTENED_CATEGORY_LENGTH,
    );
};

const parseCategoryPath = (operation: string, text: string) =>
    Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => invalid(operation),
    }).pipe(
        Effect.filterOrFail(
            (value): value is readonly string[] =>
                Array.isArray(value) &&
                value.every((part) => typeof part === 'string'),
            () => invalid(operation),
        ),
    );

/** An item a workflow step is importing. */
export interface StartedItem {
    readonly itemId: number;
    readonly importId: number;
    readonly userId: number;
    readonly attemptCount: number;
    readonly maxAttempts: number;
    readonly title: string | null;
    readonly customTitle: string | null;
    readonly normalizedFeedUrl: string;
    readonly siteUrl: string | null;
    readonly categoryPath: readonly string[];
}

const make = Effect.gen(function* () {
    const { db, query, batch, runBatch } = yield* Database;

    /**
     * True while the item is still being imported. Every write of an item's
     * completion checks it, so a step that runs twice applies once.
     */
    const itemOpen = (itemId: number) =>
        exists(
            db
                .select({ one })
                .from(i)
                .where(
                    and(
                        eq(i.id, itemId),
                        eq(i.state, constant('running')),
                        isNull(i.completedAt),
                    ),
                ),
        );

    /**
     * Recounts an import's progress from its items, so replays stay exact.
     * One aggregate pass over the items gives every count.
     */
    const recountImport = (importId: number, now: number) => {
        const countState = (state: string) =>
            sql<number>`COUNT(CASE WHEN ${items.state} = ${constant(state)} THEN 1 END)`;
        const progress = db
            .select({
                completed: count().as('completed'),
                succeeded: countState('succeeded').as('succeeded'),
                failed: countState('failed').as('failed'),
                skipped: countState('skipped').as('skipped'),
            })
            .from(items)
            .where(
                and(eq(items.importId, importId), isNotNull(items.completedAt)),
            )
            .as('progress');
        const done = sql`${imports.totalItems} = ${progress.completed}`;
        return db
            .update(imports)
            .set({
                succeededItems: sql`${progress.succeeded}`,
                failedItems: sql`${progress.failed}`,
                skippedItems: sql`${progress.skipped}`,
                state: sql`CASE WHEN ${done} THEN 'completed' ELSE 'processing' END`,
                completedAt: sql`CASE WHEN ${done} THEN ${now} ELSE NULL END`,
                startedAt: sql`COALESCE(${imports.startedAt}, ${now})`,
                updatedAt: now,
            })
            .from(progress)
            .where(
                and(
                    eq(imports.id, importId),
                    isOneOf(imports.state, ['pending', 'processing']),
                ),
            );
    };

    const importFields = {
        id: imports.id,
        state: imports.state,
        filename: imports.sourceFilename,
        totalItems: imports.totalItems,
        succeededItems: imports.succeededItems,
        failedItems: imports.failedItems,
        skippedItems: imports.skippedItems,
        startedAt: imports.startedAt,
        completedAt: imports.completedAt,
        createdAt: imports.createdAt,
        updatedAt: imports.updatedAt,
    };
    /** The first failed items of an import, shown with its progress. */
    const importErrors = (userId: number, importId: number) =>
        db
            .select({
                position: items.position,
                title: items.title,
                feedUrl: items.feedUrl,
                errorClass: sql<string>`COALESCE(${items.errorClass}, 'unknown')`,
            })
            .from(items)
            .where(
                and(
                    eq(items.importId, importId),
                    eq(items.state, constant('failed')),
                    isNotNull(items.completedAt),
                    eq(items.userId, userId),
                ),
            )
            .orderBy(items.position, items.id)
            .limit(MAX_IMPORT_ERRORS);

    const getImport = Effect.fn('opml.getImport')(function* (
        userId: number,
        importId: number,
    ) {
        const [[row], errors] = yield* batch([
            db
                .select(importFields)
                .from(imports)
                .where(
                    and(eq(imports.id, importId), eq(imports.userId, userId)),
                ),
            importErrors(userId, importId),
        ]);
        return row === undefined ? null : { ...row, errors };
    });

    /** Fails an unfinished import, for example when its workflow can't run. */
    const failImport = (importId: number, errorClass: string, message = '') =>
        Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis;
            yield* query(
                db
                    .update(imports)
                    .set({
                        state: 'failed',
                        completedAt: now,
                        errorClass,
                        errorMessage: boundedText(
                            message || 'Import could not start',
                            MAX_ERROR_MESSAGE_LENGTH,
                        ),
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(imports.id, importId),
                            isOneOf(imports.state, ['pending', 'processing']),
                        ),
                    ),
            );
        });

    const insertItem = statement(
        db.insert(items).values({
            id: sql.placeholder('id'),
            importId: sql.placeholder('importId'),
            userId: sql.placeholder('userId'),
            position: sql.placeholder('position'),
            operationId: sql.placeholder('operationId'),
            title: sql.placeholder('title'),
            customTitle: sql.placeholder('customTitle'),
            feedUrl: sql.placeholder('feedUrl'),
            normalizedFeedUrl: sql.placeholder('normalizedFeedUrl'),
            siteUrl: sql.placeholder('siteUrl'),
            categoryPathJson: sql.placeholder('categoryPathJson'),
            state: 'pending',
            maxAttempts: sql.placeholder('maxAttempts'),
            createdAt: sql.placeholder('now'),
            updatedAt: sql.placeholder('now'),
        }),
    );

    /**
     * Creates the import and one item per feed, CREATE_CHUNK_SIZE feeds per
     * batch. The import stays `pending` until its workflow starts it; an
     * import without feeds is completed at once.
     */
    const createImport = Effect.fn('opml.createImport')(function* (input: {
        readonly id: number;
        readonly userId: number;
        readonly filename: string | null;
        readonly items: readonly (ParsedOpmlItem & { readonly id: number })[];
        readonly maxAttempts: number;
    }) {
        const operation = 'opml.createImport';
        const now = yield* Clock.currentTimeMillis;
        const empty = input.items.length === 0;
        const create = Effect.gen(function* () {
            const [created] = yield* runBatch([
                db.insert(imports).values({
                    id: input.id,
                    userId: input.userId,
                    sourceFilename: input.filename,
                    state: empty ? 'completed' : 'pending',
                    totalItems: input.items.length,
                    completedAt: empty ? now : null,
                    createdAt: now,
                    updatedAt: now,
                }),
            ]);
            if (changes(created) !== 1) return yield* invalid(operation);

            for (
                let offset = 0;
                offset < input.items.length;
                offset += CREATE_CHUNK_SIZE
            ) {
                const results = yield* runBatch(
                    input.items
                        .slice(offset, offset + CREATE_CHUNK_SIZE)
                        .map((item) =>
                            insertItem({
                                ...item,
                                importId: input.id,
                                userId: input.userId,
                                operationId: `opml-import:${input.id}:${item.position}`,
                                maxAttempts: input.maxAttempts,
                                now,
                                categoryPathJson: JSON.stringify(
                                    item.categoryPath,
                                ),
                            }),
                        ),
                );
                if (results.some((result) => changes(result) !== 1)) {
                    return yield* invalid(operation);
                }
            }
        });
        yield* create.pipe(
            Effect.tapError((error) =>
                failImport(input.id, 'creation_failed', error.message).pipe(
                    Effect.ignore,
                ),
            ),
        );

        const created = yield* getImport(input.userId, input.id);
        if (created === null) return yield* invalid(operation);
        return created;
    });

    /**
     * Moves a pending import to `processing`, and returns the items its
     * workflow still has to import, in file order.
     */
    const startImport = Effect.fn('opml.startImport')(function* (
        importId: number,
    ) {
        const now = yield* Clock.currentTimeMillis;
        const [, [row], open] = yield* batch([
            db
                .update(imports)
                .set({ state: 'processing', startedAt: now, updatedAt: now })
                .where(
                    and(
                        eq(imports.id, importId),
                        eq(imports.state, constant('pending')),
                    ),
                ),
            db
                .select({ state: imports.state })
                .from(imports)
                .where(eq(imports.id, importId)),
            db
                .select({ id: items.id })
                .from(items)
                .where(
                    and(
                        eq(items.importId, importId),
                        isNull(items.completedAt),
                    ),
                )
                .orderBy(items.position, items.id),
        ]);
        return row?.state === 'processing' ? open.map(({ id }) => id) : [];
    });

    /**
     * Marks the item `running` for one more attempt. Returns null when the
     * item is already done, or its import was failed or deleted.
     */
    const startItem = Effect.fn('opml.startItem')(function* (itemId: number) {
        const now = yield* Clock.currentTimeMillis;
        const [started, [row]] = yield* batch([
            db
                .update(items)
                .set({
                    state: 'running',
                    // A replayed step must not break attempt_count <= max.
                    attemptCount: sql`MIN(${items.attemptCount} + 1, ${items.maxAttempts})`,
                    startedAt: sql`COALESCE(${items.startedAt}, ${now})`,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.id, itemId),
                        isNull(items.completedAt),
                        exists(
                            db
                                .select({ one })
                                .from(imports)
                                .where(
                                    and(
                                        eq(imports.id, items.importId),
                                        eq(
                                            imports.state,
                                            constant('processing'),
                                        ),
                                    ),
                                ),
                        ),
                    ),
                ),
            db
                .select({
                    itemId: items.id,
                    importId: items.importId,
                    userId: items.userId,
                    attemptCount: items.attemptCount,
                    maxAttempts: items.maxAttempts,
                    title: items.title,
                    customTitle: items.customTitle,
                    normalizedFeedUrl: items.normalizedFeedUrl,
                    siteUrl: items.siteUrl,
                    categoryPathJson: items.categoryPathJson,
                })
                .from(items)
                .where(eq(items.id, itemId)),
        ]);
        if (changes(started) !== 1 || row === undefined) return null;
        const { categoryPathJson, ...item } = row;
        return {
            ...item,
            categoryPath: yield* parseCategoryPath(
                'opml.startItem',
                categoryPathJson,
            ),
        } satisfies StartedItem;
    });

    const firstRefreshEntries = makeFirstRefreshEntries(db);

    /**
     * Subscribes the item's user to its discovered feed, in one batch that
     * applies only while the item is running. The first item to bring a
     * feed stores its first refresh and entries; a feed that already has
     * entries or a successful refresh is left as it is. The item ends
     * `succeeded`, or `skipped` when the user already followed the feed.
     * Returns null when another attempt completed the item first.
     */
    const completeItem = Effect.fn('opml.completeItem')(function* (input: {
        readonly item: StartedItem;
        readonly categoryId: number;
        readonly historyId: number;
        readonly feedUrl: string;
        readonly feedName: string;
        readonly categoryName: string;
        readonly siteUrl: string | null;
        readonly faviconUrl: string | null;
        readonly etag: string | null;
        readonly lastModified: string | null;
        readonly publisherRefreshIntervalMs?: number | null;
        readonly httpStatus: number;
        readonly durationMs: number;
        readonly entries: readonly ProcessedRefreshEntry[];
        readonly completedAt: number;
        readonly nextRefreshAt: number;
    }) {
        const operation = 'opml.completeItem';
        const { item, feedUrl, historyId, completedAt: now } = input;
        const open = itemOpen(item.itemId);
        const unchangedRefreshes = input.entries.length > 0 ? 0 : 1;
        const category = and(
            eq(c.userId, item.userId),
            sql`${c.name} = ${input.categoryName} COLLATE NOCASE`,
        );
        const newEntries = yield* firstRefreshEntries(operation, {
            ...input,
            now,
        });
        // A new site or feed icon URL makes the favicon job look again.
        const faviconSourceChanged = [
            input.siteUrl === null
                ? undefined
                : sql`${f.siteUrl} IS NOT ${input.siteUrl}`,
            input.faviconUrl === null
                ? undefined
                : sql`${f.feedFaviconUrl} IS NOT ${input.faviconUrl}`,
        ].filter((condition) => condition !== undefined);

        const results = yield* runBatch([
            db
                .insert(c)
                .select(
                    db
                        .select(
                            insertRow({
                                id: value(input.categoryId),
                                userId: value(item.userId),
                                name: value(input.categoryName),
                                createdAt: value(now),
                                updatedAt: value(now),
                            }),
                        )
                        .from(i)
                        .where(
                            and(
                                eq(i.id, item.itemId),
                                eq(i.state, constant('running')),
                                isNull(i.completedAt),
                            ),
                        ),
                )
                .onConflictDoNothing({
                    target: [c.userId, sql`name COLLATE NOCASE`],
                }),
            db
                .insert(f)
                .select(
                    db
                        .select(
                            newFeedRow({
                                ...input,
                                name: input.feedName,
                                entryCount: input.entries.length,
                                now,
                            }),
                        )
                        .from(feedIdSequence)
                        .where(and(eq(feedIdSequence.singleton, 1), open)),
                )
                .onConflictDoNothing({ target: f.feedUrl }),
            db.insert(fr).select(
                db
                    .select(
                        insertRow({
                            id: value(historyId),
                            feedId: f.id,
                            jobId: NULL,
                            refreshedAt: value(now),
                            wasSuccessful: value(1),
                            wasNotModified: value(0),
                            httpStatus: value(input.httpStatus),
                            entriesSeen: value(input.entries.length),
                            entriesCreated: value(0),
                            entriesUpdated: value(0),
                            durationMs: value(input.durationMs),
                            errorClass: NULL,
                            errorMessage: NULL,
                            createdAt: value(now),
                        }),
                    )
                    .from(f)
                    .where(
                        and(
                            eq(f.feedUrl, feedUrl),
                            open,
                            // The statement above created the feed, or the
                            // feed never got content.
                            sql`(changes() = 1 OR ${and(
                                isNull(f.lastSuccessfulRefreshAt),
                                notExists(
                                    db
                                        .select({ one })
                                        .from(e)
                                        .where(eq(e.feedId, f.id)),
                                ),
                                notExists(
                                    db
                                        .select({ one })
                                        .from(prior)
                                        .where(
                                            and(
                                                eq(prior.feedId, f.id),
                                                eq(prior.wasSuccessful, true),
                                            ),
                                        ),
                                ),
                            )})`,
                        ),
                    ),
            ),
            ...newEntries,
            db
                .update(f)
                .set({
                    name: input.feedName,
                    siteUrl: sql`COALESCE(${input.siteUrl}, ${f.siteUrl})`,
                    ...(faviconSourceChanged.length === 0
                        ? {}
                        : {
                              faviconUpdatedAt: sql`CASE WHEN ${sql.join(faviconSourceChanged, sql` OR `)} THEN NULL ELSE ${f.faviconUpdatedAt} END`,
                          }),
                    feedFaviconUrl: sql`COALESCE(${input.faviconUrl}, ${f.feedFaviconUrl})`,
                    etag: input.etag,
                    lastModified: input.lastModified,
                    isGone: false,
                    movedToUrl: null,
                    consecutiveFailures: 0,
                    lastAttemptAt: now,
                    lastSuccessfulRefreshAt: now,
                    latestEntryAt: input.entries.reduce<number | null>(
                        (latest, entry) =>
                            Math.max(
                                latest ?? entry.publishedAt,
                                entry.publishedAt,
                            ),
                        null,
                    ),
                    nextRefreshAt: input.nextRefreshAt,
                    publisherRefreshIntervalMs:
                        input.publisherRefreshIntervalMs ?? null,
                    consecutiveUnchangedRefreshes: unchangedRefreshes,
                    lastErrorClass: null,
                    lastErrorMessage: null,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(f.feedUrl, feedUrl),
                        isFirstRefresh(db, historyId, f.id),
                    ),
                ),
            db
                .update(fr)
                .set({
                    entriesCreated: input.entries.length,
                    entriesUpdated: 0,
                })
                .where(and(eq(fr.id, historyId), isNull(fr.jobId))),
            db
                .insert(chartDailyRefreshes)
                .select(
                    db
                        .select(
                            insertRow({
                                feedId: fr.feedId,
                                dayStart: sql<number>`${fr.refreshedAt} - (${fr.refreshedAt} % 86400000)`,
                                attemptsCount: value(1),
                                successesCount: value(1),
                                failuresCount: value(0),
                                entriesCreatedCount: fr.entriesCreated,
                                createdAt: fr.refreshedAt,
                                updatedAt: fr.refreshedAt,
                            }),
                        )
                        .from(fr)
                        // Only when the statement above updated the history.
                        .where(and(eq(fr.id, historyId), sql`changes() = 1`)),
                )
                .onConflictDoUpdate({
                    target: [
                        chartDailyRefreshes.feedId,
                        chartDailyRefreshes.dayStart,
                    ],
                    set: {
                        attemptsCount: sql`${chartDailyRefreshes.attemptsCount} + 1`,
                        successesCount: sql`${chartDailyRefreshes.successesCount} + 1`,
                        entriesCreatedCount: sql`${chartDailyRefreshes.entriesCreatedCount} + excluded.entries_created_count`,
                        updatedAt: sql`excluded.updated_at`,
                    },
                }),
            db
                .insert(fs)
                .select(
                    db
                        .select(
                            insertRow({
                                userId: value(item.userId),
                                feedId: f.id,
                                categoryId: c.id,
                                customFeedName: value(item.customTitle),
                                filterRulesJson: NULL,
                                readThroughEntryId: NULL,
                                createdAt: value(now),
                                updatedAt: value(now),
                                filterRevision: value(0),
                                dismissedMovedUrl: NULL,
                                readThroughCount: value(0),
                            }),
                        )
                        .from(f)
                        .innerJoin(c, category)
                        .where(and(eq(f.feedUrl, feedUrl), open)),
                )
                .onConflictDoNothing({ target: [fs.userId, fs.feedId] }),
            db
                .update(items)
                .set({
                    // Whether the statement above subscribed the user.
                    state: sql`CASE WHEN changes() = 1 THEN 'succeeded' ELSE 'skipped' END`,
                    feedId: sql`(${db
                        .select({ id: f.id })
                        .from(f)
                        .where(eq(f.feedUrl, feedUrl))})`,
                    categoryId: sql`(${db
                        .select({ id: c.id })
                        .from(c)
                        .where(category)})`,
                    completedAt: now,
                    errorClass: null,
                    errorMessage: null,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.id, item.itemId),
                        eq(items.state, constant('running')),
                        isNull(items.completedAt),
                    ),
                ),
            recountImport(item.importId, now),
            db
                .select({ state: items.state })
                .from(items)
                .where(eq(items.id, item.itemId)),
        ]);

        const [newCategory, newFeed, firstHistory] = results;
        const entryResults = results.slice(3, 3 + newEntries.length);
        const [feedUpdate, historyUpdate, chart, subscription, completed] =
            results.slice(3 + newEntries.length);
        const itemState = results.at(-1);
        // Another attempt completed the item: every guarded write was a no-op.
        if (changes(completed) === 0) return null;
        const bootstrapped = changes(firstHistory) === 1;
        if (
            changes(newCategory) > 1 ||
            ![0, 2].includes(changes(newFeed)) ||
            changes(firstHistory) > 1 ||
            (changes(newFeed) > 0 && !bootstrapped) ||
            changes(subscription) > 1 ||
            !firstRefreshEntriesApplied(entryResults, bootstrapped) ||
            [feedUpdate, historyUpdate, chart].some(
                (result) => changes(result) !== (bootstrapped ? 1 : 0),
            )
        ) {
            return yield* invalid(operation);
        }
        const state: unknown = itemState?.results[0]?.state;
        if (state === 'succeeded' || state === 'skipped') {
            return { state } as const;
        }
        return yield* invalid(operation);
    });

    /**
     * Records why a running item failed. A terminal failure completes it as
     * `failed`; otherwise it stays open for the workflow's next attempt.
     */
    const recordFailure = Effect.fn('opml.recordFailure')(function* (input: {
        readonly item: Pick<StartedItem, 'itemId' | 'importId'>;
        readonly terminal: boolean;
        readonly errorClass: string;
        readonly errorMessage: string;
    }) {
        const now = yield* Clock.currentTimeMillis;
        const [item] = yield* runBatch([
            db
                .update(items)
                .set({
                    state: 'failed',
                    completedAt: input.terminal ? now : null,
                    errorClass: boundedText(
                        input.errorClass,
                        MAX_ERROR_CLASS_LENGTH,
                    ),
                    errorMessage: boundedText(
                        input.errorMessage,
                        MAX_ERROR_MESSAGE_LENGTH,
                    ),
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.id, input.item.itemId),
                        eq(items.state, constant('running')),
                        isNull(items.completedAt),
                    ),
                ),
            recountImport(input.item.importId, now),
        ]);
        return changes(item) === 1;
    });

    /**
     * Fails an item the workflow gave up on, keeping the error its last
     * attempt recorded.
     */
    const giveUpItem = Effect.fn('opml.giveUpItem')(function* (input: {
        readonly importId: number;
        readonly itemId: number;
        readonly errorClass: string;
    }) {
        const now = yield* Clock.currentTimeMillis;
        yield* runBatch([
            db
                .update(items)
                .set({
                    state: 'failed',
                    completedAt: now,
                    errorClass: sql`COALESCE(${items.errorClass}, ${boundedText(input.errorClass, MAX_ERROR_CLASS_LENGTH)})`,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.id, input.itemId),
                        eq(items.importId, input.importId),
                        isNull(items.completedAt),
                    ),
                ),
            recountImport(input.importId, now),
        ]);
    });

    /** Fails imports whose workflow never started them before `before`. */
    const failUnstartedImports = Effect.fn('opml.failUnstartedImports')(
        function* (before: number, limit: number) {
            const now = yield* Clock.currentTimeMillis;
            const result = yield* query(
                db
                    .update(imports)
                    .set({
                        state: 'failed',
                        completedAt: now,
                        errorClass: 'not_started',
                        errorMessage: 'Import did not start',
                        updatedAt: now,
                    })
                    .where(
                        inArray(
                            imports.id,
                            db
                                .select({ id: imports.id })
                                .from(imports)
                                .where(
                                    and(
                                        eq(imports.state, constant('pending')),
                                        lt(imports.updatedAt, before),
                                    ),
                                )
                                .limit(limit),
                        ),
                    ),
            );
            return changes(result);
        },
    );

    /** Processing imports with no progress since `before`, oldest first. */
    const stalledImports = Effect.fn('opml.stalledImports')(function* (
        before: number,
        limit: number,
    ) {
        const rows = yield* query(
            db
                .select({ id: imports.id })
                .from(imports)
                .where(
                    and(
                        eq(imports.state, constant('processing')),
                        lt(imports.updatedAt, before),
                    ),
                )
                .orderBy(imports.updatedAt, imports.id)
                .limit(limit),
        );
        return rows.map(({ id }) => id);
    });

    return {
        createImport,
        getImport,

        /** The user's latest imports, newest first. */
        listImports: Effect.fn('opml.listImports')(function* (userId: number) {
            const rows = yield* query(
                db
                    .select(importFields)
                    .from(imports)
                    .where(eq(imports.userId, userId))
                    .orderBy(
                        sql`${imports.createdAt} DESC`,
                        sql`${imports.id} DESC`,
                    )
                    .limit(MAX_RECENT_IMPORTS),
            );
            const [first, ...rest] = rows.map((row) =>
                importErrors(userId, row.id),
            );
            if (first === undefined) return [];
            const errors = yield* batch([first, ...rest]);
            return rows.map((row, index) => ({
                ...row,
                errors: errors[index] ?? [],
            }));
        }),

        /** The user's subscriptions, in export order. */
        exportSubscriptions: (userId: number) =>
            query(
                db
                    .select({
                        category: c.name,
                        canonicalTitle: f.name,
                        customTitle: fs.customFeedName,
                        feedUrl: f.feedUrl,
                        siteUrl: f.siteUrl,
                    })
                    .from(fs)
                    .innerJoin(f, eq(f.id, fs.feedId))
                    .innerJoin(
                        c,
                        and(eq(c.id, fs.categoryId), eq(c.userId, fs.userId)),
                    )
                    .where(eq(fs.userId, userId))
                    .orderBy(
                        sql`${c.name} COLLATE NOCASE`,
                        c.id,
                        sql`COALESCE(${fs.customFeedName}, ${f.name}) COLLATE NOCASE`,
                        f.id,
                    ),
            ),

        failImport,
        startImport,
        startItem,
        completeItem,
        recordFailure,
        giveUpItem,
        failUnstartedImports,
        stalledImports,
    };
});

export class OpmlRepository extends Context.Service<OpmlRepository>()(
    'larafeed/OpmlRepository',
    { make },
) {
    static readonly layer = Layer.effect(OpmlRepository, make);
}
