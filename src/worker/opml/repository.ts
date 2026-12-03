import {
    and,
    count,
    eq,
    exists,
    gte,
    inArray,
    isNotNull,
    isNull,
    lte,
    ne,
    notExists,
    notInArray,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database, insertRow, NULL, statement, value } from '../db/database';
import {
    chartDailyRefreshes,
    entries,
    entryContents,
    entryIdSequence,
    feedIdSequence,
    feedRefreshes,
    feedSubscriptions,
    feeds,
    jobs,
    opmlImportItems,
    opmlImports,
    outboxMessages,
    subscriptionCategories,
} from '../db/schema';
import { InvariantError } from '../errors';
import { MAX_CONTENT_BYTES } from '../feeds/sanitize';
import type { ProcessedRefreshEntry } from '../jobs';
import { OpmlLeaseLostError } from './errors';
import {
    MAX_FLATTENED_CATEGORY_LENGTH,
    MAX_IMPORT_ERRORS,
    MAX_OUTBOX_ATTEMPTS,
    MAX_OUTBOX_BATCH,
    MAX_QUEUE_SEND_BATCH,
    MAX_RECENT_IMPORTS,
    MAX_RECOVERY_BATCH,
    OPML_IMPORT_JOB_KIND,
    OPML_IMPORT_TOPIC,
    type ParsedOpmlItem,
} from './types';

const MAX_ERROR_CLASS_LENGTH = 64;
const MAX_ERROR_MESSAGE_LENGTH = 512;
const CREATE_CHUNK_SIZE = 20;
const DELIVERY_LOST = 'Queue delivery was not completed';

const imports = opmlImports;
const items = opmlImportItems;
const outbox = outboxMessages;
const c = subscriptionCategories;
const f = feeds;
const fs = feedSubscriptions;
const fr = feedRefreshes;
const p = alias(opmlImports, 'p');
const i = alias(opmlImportItems, 'i');
const j = alias(jobs, 'j');
const o = alias(outboxMessages, 'o');
const e = alias(entries, 'e');
const history = alias(feedRefreshes, 'history');
const prior = alias(feedRefreshes, 'prior');

const one = sql`1`;

/**
 * A constant written into the SQL instead of bound. SQLite uses a partial
 * index, such as `outbox_messages_pending`, only when the query's own text
 * implies the index's WHERE clause; a bound value does not.
 */
const constant = (text: string) => sql.raw(`'${text}'`);
const isOneOf = (column: SQLiteColumn, states: readonly string[]) =>
    inArray(column, states.map(constant));
const isNoneOf = (column: SQLiteColumn, states: readonly string[]) =>
    notInArray(column, states.map(constant));
const TERMINAL_JOB_STATES = ['succeeded', 'dead_lettered', 'canceled'];

const boundedLimit = (limit: number, maximum: number) =>
    Math.max(1, Math.min(maximum, Math.trunc(limit)));
const boundedText = (text: string, maximum: number) =>
    (text.trim() || 'unknown').slice(0, maximum);
const isSafeId = (id: number) => Number.isSafeInteger(id) && id > 0;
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

const parseJson = <A>(
    operation: string,
    text: string,
    isValid: (value: unknown) => value is A,
) =>
    Effect.try({
        try: () => JSON.parse(text) as unknown,
        catch: () => invalid(operation),
    }).pipe(Effect.filterOrFail(isValid, () => invalid(operation)));
const isQueueMessage = (
    value: unknown,
): value is { readonly operationId: string } =>
    typeof value === 'object' &&
    value !== null &&
    'operationId' in value &&
    typeof value.operationId === 'string' &&
    value.operationId.length > 0 &&
    Object.keys(value).length === 1;
const isCategoryPath = (value: unknown): value is readonly string[] =>
    Array.isArray(value) && value.every((part) => typeof part === 'string');

/** An outbox message a dispatcher leased. */
export interface LeasedOutboxMessage {
    readonly id: number;
    readonly jobId: number;
    readonly operationId: string;
    readonly attemptCount: number;
    readonly leaseOwner: string;
    readonly leaseExpiresAt: number;
}

/**
 * The owner and IDs of `messages`, which must come from one lease that is
 * still valid at `now`.
 */
const leasedBatch = (
    operation: string,
    messages: readonly LeasedOutboxMessage[],
    now: number,
) => {
    const owner = messages[0]?.leaseOwner;
    const ids = messages.map((message) => message.id);
    if (
        owner === undefined ||
        messages.length > MAX_QUEUE_SEND_BATCH ||
        new Set(ids).size !== ids.length ||
        messages.some(
            (message) =>
                !isSafeId(message.id) ||
                !isSafeId(message.jobId) ||
                message.leaseOwner !== owner ||
                message.leaseExpiresAt < now,
        )
    ) {
        return Effect.fail(invalid(operation));
    }
    return Effect.succeed({ owner, ids });
};

/** The job lease a consumer holds while it processes an item. */
interface Lease {
    readonly operationId: string;
    readonly leaseOwner: string;
}

const make = Effect.gen(function* () {
    const { db, query, batch, runBatch } = yield* Database;

    const leaseHeld = (
        job: typeof j | typeof jobs,
        lease: Lease,
        now: number,
    ) =>
        and(
            eq(job.operationId, lease.operationId),
            eq(job.kind, constant(OPML_IMPORT_JOB_KIND)),
            eq(job.state, constant('running')),
            eq(job.leaseOwner, lease.leaseOwner),
            gte(job.leaseExpiresAt, now),
        );
    const whileLeaseHeld = (lease: Lease, now: number) =>
        exists(
            db
                .select({ one })
                .from(j)
                .where(leaseHeld(j, lease, now)),
        );

    /**
     * Recounts an import's progress from its items, so replays stay exact.
     * One aggregate pass over the items gives every count; separate
     * subqueries would read them up to five times per completion.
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

    /** Recounts the progress of the imports matching `where`. */
    const recountImports = (where: SQL, now: number) => {
        const countItems = (state?: string) =>
            sql<number>`(${db
                .select({ count: count() })
                .from(items)
                .where(
                    and(
                        eq(items.importId, imports.id),
                        state === undefined
                            ? undefined
                            : eq(items.state, constant(state)),
                        isNotNull(items.completedAt),
                    ),
                )})`;
        const done = sql`${imports.totalItems} = ${countItems()}`;
        return db
            .update(imports)
            .set({
                succeededItems: countItems('succeeded'),
                failedItems: countItems('failed'),
                skippedItems: countItems('skipped'),
                state: sql`CASE WHEN ${done} THEN 'completed' ELSE ${imports.state} END`,
                completedAt: sql`CASE WHEN ${done} THEN ${now} ELSE ${imports.completedAt} END`,
                updatedAt: now,
            })
            .where(
                and(where, isOneOf(imports.state, ['pending', 'processing'])),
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

    const insertJob = statement(
        db.insert(jobs).values({
            id: sql.placeholder('jobId'),
            operationId: sql.placeholder('operationId'),
            kind: OPML_IMPORT_JOB_KIND,
            state: 'pending',
            payloadJson: sql.placeholder('jobPayload'),
            maxAttempts: sql.placeholder('maxAttempts'),
            availableAt: sql.placeholder('now'),
            createdAt: sql.placeholder('now'),
            updatedAt: sql.placeholder('now'),
        }),
    );
    const insertOutboxMessage = statement(
        db.insert(outbox).values({
            id: sql.placeholder('outboxId'),
            jobId: sql.placeholder('jobId'),
            topic: OPML_IMPORT_TOPIC,
            payloadJson: sql.placeholder('queuePayload'),
            state: 'pending',
            availableAt: sql.placeholder('now'),
            createdAt: sql.placeholder('now'),
            updatedAt: sql.placeholder('now'),
        }),
    );
    const insertItem = statement(
        db.insert(items).values({
            id: sql.placeholder('id'),
            importId: sql.placeholder('importId'),
            userId: sql.placeholder('userId'),
            position: sql.placeholder('position'),
            operationId: sql.placeholder('operationId'),
            jobId: sql.placeholder('jobId'),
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
     * Creates the import, then a job, an outbox message and an item per
     * feed, CREATE_CHUNK_SIZE feeds per batch. The import stays `pending`,
     * which the dispatcher skips, until every item exists.
     */
    const createImport = Effect.fn('opml.createImport')(function* (input: {
        readonly id: number;
        readonly userId: number;
        readonly filename: string | null;
        readonly items: readonly (ParsedOpmlItem & {
            readonly id: number;
            readonly jobId: number;
            readonly outboxId: number;
            readonly operationId: string;
        })[];
        readonly maxAttempts: number;
    }) {
        const operation = 'opml.createImport';
        const now = yield* Clock.currentTimeMillis;
        const pending = and(
            eq(imports.id, input.id),
            eq(imports.userId, input.userId),
            eq(imports.state, constant('pending')),
        );
        const create = Effect.gen(function* () {
            const [created] = yield* runBatch([
                db.insert(imports).values({
                    id: input.id,
                    userId: input.userId,
                    sourceFilename: input.filename,
                    state: 'pending',
                    totalItems: input.items.length,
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
                const chunk = input.items.slice(
                    offset,
                    offset + CREATE_CHUNK_SIZE,
                );
                const results = yield* runBatch(
                    chunk.flatMap((item) => {
                        const values = {
                            ...item,
                            importId: input.id,
                            userId: input.userId,
                            maxAttempts: input.maxAttempts,
                            now,
                            jobPayload: JSON.stringify({
                                itemId: item.id,
                                importId: input.id,
                                userId: input.userId,
                            }),
                            queuePayload: JSON.stringify({
                                operationId: item.operationId,
                            }),
                            categoryPathJson: JSON.stringify(item.categoryPath),
                        };
                        return [
                            insertJob(values),
                            insertOutboxMessage(values),
                            insertItem(values),
                        ];
                    }),
                );
                if (results.some((result) => changes(result) !== 1)) {
                    return yield* invalid(operation);
                }
            }

            const empty = sql`${imports.totalItems} = 0`;
            const [activated] = yield* runBatch([
                db
                    .update(imports)
                    .set({
                        state: sql`CASE WHEN ${empty} THEN 'completed' ELSE 'processing' END`,
                        startedAt: sql`CASE WHEN ${empty} THEN NULL ELSE ${now} END`,
                        completedAt: sql`CASE WHEN ${empty} THEN ${now} ELSE NULL END`,
                        updatedAt: now,
                    })
                    .where(pending),
            ]);
            if (changes(activated) !== 1) return yield* invalid(operation);
        });
        yield* create.pipe(
            Effect.tapError((error) =>
                // Best effort: recovery fails a stale pending import too.
                query(
                    db
                        .update(imports)
                        .set({
                            state: 'failed',
                            completedAt: now,
                            errorClass: 'creation_failed',
                            errorMessage: boundedText(
                                error.message || 'Import creation failed',
                                MAX_ERROR_MESSAGE_LENGTH,
                            ),
                            updatedAt: now,
                        })
                        .where(pending),
                ).pipe(Effect.ignore),
            ),
        );

        const created = yield* getImport(input.userId, input.id);
        if (created === null) return yield* invalid(operation);
        return created;
    });

    /**
     * The first `limit` outbox messages of processing imports in `state`
     * that `due` selects, by `order`. `importId` keeps one import's.
     */
    const dispatchable = (
        state: 'pending' | 'leased',
        due: SQL,
        order: SQLiteColumn,
        importId: number | undefined,
        limit: number,
    ) =>
        db
            .select({ id: o.id })
            .from(o)
            .innerJoin(j, eq(j.id, o.jobId))
            .innerJoin(i, eq(i.jobId, j.id))
            .innerJoin(p, eq(p.id, i.importId))
            .where(
                and(
                    eq(o.topic, OPML_IMPORT_TOPIC),
                    eq(j.kind, OPML_IMPORT_JOB_KIND),
                    eq(p.state, constant('processing')),
                    // One shape for both cases keeps the plan on the
                    // partial index; `p.id = ?` alone makes SQLite start
                    // from the import and read all of its items.
                    sql`(${importId ?? null} IS NULL OR ${p.id} = ${importId ?? null})`,
                    eq(o.state, constant(state)),
                    due,
                ),
            )
            .orderBy(order, o.id)
            .limit(limit);

    /**
     * Leases due outbox messages to `owner`. Expired leases go back to
     * pending first, so a crashed dispatcher's messages are sent again.
     */
    const leaseOutbox = Effect.fn('opml.leaseOutbox')(function* (input: {
        readonly owner: string;
        readonly leaseMs: number;
        readonly limit: number;
        readonly importId?: number;
    }) {
        const now = yield* Clock.currentTimeMillis;
        const limit = boundedLimit(input.limit, MAX_OUTBOX_BATCH);
        if (input.importId !== undefined && !isSafeId(input.importId)) {
            return yield* invalid('opml.leaseOutbox');
        }
        const leaseExpiresAt = now + Math.max(1, input.leaseMs);
        const [, leased] = yield* batch([
            db
                .update(outbox)
                .set({
                    state: 'pending',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    availableAt: sql`MIN(${outbox.availableAt}, ${now})`,
                    updatedAt: now,
                })
                .where(
                    inArray(
                        outbox.id,
                        dispatchable(
                            'leased',
                            lte(o.leaseExpiresAt, now),
                            o.leaseExpiresAt,
                            input.importId,
                            limit,
                        ),
                    ),
                ),
            db
                .update(outbox)
                .set({
                    state: 'leased',
                    leaseOwner: input.owner,
                    leaseExpiresAt,
                    updatedAt: now,
                })
                .where(
                    inArray(
                        outbox.id,
                        dispatchable(
                            'pending',
                            lte(o.availableAt, now),
                            o.availableAt,
                            input.importId,
                            limit,
                        ),
                    ),
                )
                .returning({
                    id: outbox.id,
                    jobId: outbox.jobId,
                    payloadJson: outbox.payloadJson,
                    attemptCount: outbox.attemptCount,
                }),
        ]);
        return yield* Effect.forEach(leased, ({ payloadJson, ...message }) =>
            parseJson('opml.leaseOutbox', payloadJson, isQueueMessage).pipe(
                Effect.map(
                    ({ operationId }): LeasedOutboxMessage => ({
                        ...message,
                        operationId,
                        leaseOwner: input.owner,
                        leaseExpiresAt,
                    }),
                ),
            ),
        );
    });

    /** The messages with `ids` that `owner` still leases at `now`. */
    const stillLeased = (ids: readonly number[], owner: string, now: number) =>
        and(
            inArray(outbox.id, ids),
            eq(outbox.topic, OPML_IMPORT_TOPIC),
            eq(outbox.state, constant('leased')),
            eq(outbox.leaseOwner, owner),
            gte(outbox.leaseExpiresAt, now),
        );

    /**
     * Records that `messages` reached the Queue: their jobs and items are
     * queued, and the messages sent. `now` is the time of their lease.
     */
    const markDispatchedBatch = Effect.fn('opml.markDispatchedBatch')(
        function* (messages: readonly LeasedOutboxMessage[], now: number) {
            if (messages.length === 0) return;
            const operation = 'opml.markDispatchedBatch';
            const { owner, ids } = yield* leasedBatch(operation, messages, now);
            const leasedJobIds = db
                .select({ jobId: outbox.jobId })
                .from(outbox)
                .where(stillLeased(ids, owner, now));
            const [queuedJobs, queuedItems, sent] = yield* batch([
                db
                    .update(jobs)
                    .set({ state: 'queued', updatedAt: now })
                    .where(
                        and(
                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                            isOneOf(jobs.state, ['pending', 'failed']),
                            inArray(jobs.id, leasedJobIds),
                        ),
                    ),
                db
                    .update(items)
                    .set({ state: 'queued', updatedAt: now })
                    .where(
                        and(
                            isOneOf(items.state, ['pending', 'failed']),
                            isNull(items.completedAt),
                            inArray(items.jobId, leasedJobIds),
                        ),
                    ),
                db
                    .update(outbox)
                    .set({
                        state: 'sent',
                        sentAt: now,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        updatedAt: now,
                    })
                    .where(stillLeased(ids, owner, now)),
            ]);
            if (
                changes(queuedJobs) > messages.length ||
                changes(queuedItems) > messages.length ||
                changes(sent) !== messages.length
            ) {
                return yield* invalid(operation);
            }
        },
    );

    /**
     * Returns `messages` to the outbox after a failed Queue send, due again
     * at `availableAt`. A message out of attempts is dead-lettered, with
     * its job and item. `now` is the time of their lease.
     */
    const releaseOutboxBatch = Effect.fn('opml.releaseOutboxBatch')(
        function* (input: {
            readonly messages: readonly LeasedOutboxMessage[];
            readonly now: number;
            readonly availableAt: number;
            readonly errorClass: string;
            readonly errorMessage: string;
        }) {
            const { messages, now } = input;
            if (messages.length === 0) return;
            const operation = 'opml.releaseOutboxBatch';
            const { owner, ids } = yield* leasedBatch(operation, messages, now);
            const errorClass = boundedText(
                input.errorClass,
                MAX_ERROR_CLASS_LENGTH,
            );
            const errorMessage = boundedText(
                input.errorMessage,
                MAX_ERROR_MESSAGE_LENGTH,
            );
            const deadJobIds = db
                .select({ jobId: outbox.jobId })
                .from(outbox)
                .where(
                    and(
                        inArray(outbox.id, ids),
                        eq(outbox.state, constant('dead_lettered')),
                    ),
                );
            const [released, ...dead] = yield* batch([
                db
                    .update(outbox)
                    .set({
                        state: sql`CASE WHEN ${outbox.attemptCount} + 1 >= ${MAX_OUTBOX_ATTEMPTS} THEN 'dead_lettered' ELSE 'pending' END`,
                        attemptCount: sql`${outbox.attemptCount} + 1`,
                        availableAt: Math.max(now, input.availableAt),
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        lastErrorClass: errorClass,
                        lastErrorMessage: errorMessage,
                        updatedAt: now,
                    })
                    .where(stillLeased(ids, owner, now)),
                db
                    .update(jobs)
                    .set({
                        state: 'dead_lettered',
                        completedAt: now,
                        lastErrorClass: errorClass,
                        lastErrorMessage: errorMessage,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                            isNoneOf(jobs.state, TERMINAL_JOB_STATES),
                            inArray(jobs.id, deadJobIds),
                        ),
                    ),
                db
                    .update(items)
                    .set({
                        state: 'failed',
                        completedAt: now,
                        errorClass,
                        errorMessage,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            isNull(items.completedAt),
                            inArray(items.jobId, deadJobIds),
                        ),
                    ),
                recountImports(
                    inArray(
                        imports.id,
                        db
                            .selectDistinct({ importId: i.importId })
                            .from(i)
                            .innerJoin(o, eq(o.jobId, i.jobId))
                            .where(inArray(o.id, ids)),
                    ),
                    now,
                ),
            ]);
            if (
                changes(released) !== messages.length ||
                dead.some((result) => changes(result) > messages.length)
            ) {
                return yield* invalid(operation);
            }
        },
    );

    /**
     * Leases the job of `operationId` to `owner` and marks its item
     * running. Without a lease, says why: done, dead, busy, not yet due,
     * or missing.
     */
    const claimJob = Effect.fn('opml.claimJob')(function* (input: {
        readonly operationId: string;
        readonly owner: string;
        readonly leaseMs: number;
    }) {
        const now = yield* Clock.currentTimeMillis;
        const leaseExpiresAt = now + Math.max(1, input.leaseMs);
        const lease = {
            operationId: input.operationId,
            leaseOwner: input.owner,
        };
        const [claimedJob, claimedItem, [row]] = yield* batch([
            db
                .update(jobs)
                .set({
                    state: 'running',
                    attemptCount: sql`${jobs.attemptCount} + 1`,
                    leaseOwner: input.owner,
                    leaseExpiresAt,
                    startedAt: sql`COALESCE(${jobs.startedAt}, ${now})`,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(jobs.operationId, input.operationId),
                        eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                        isOneOf(jobs.state, ['pending', 'queued', 'failed']),
                        lte(jobs.availableAt, now),
                        sql`${jobs.attemptCount} < ${jobs.maxAttempts}`,
                        exists(
                            db
                                .select({ one })
                                .from(i)
                                .innerJoin(p, eq(p.id, i.importId))
                                .where(
                                    and(
                                        eq(i.jobId, jobs.id),
                                        isNull(i.completedAt),
                                        isOneOf(p.state, [
                                            'pending',
                                            'processing',
                                        ]),
                                    ),
                                ),
                        ),
                    ),
                ),
            db
                .update(items)
                .set({
                    state: 'running',
                    attemptCount: sql`(${db
                        .select({ attemptCount: jobs.attemptCount })
                        .from(jobs)
                        .where(eq(jobs.id, items.jobId))})`,
                    startedAt: sql`COALESCE(${items.startedAt}, ${now})`,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.operationId, input.operationId),
                        isNull(items.completedAt),
                        exists(
                            db
                                .select({ one })
                                .from(j)
                                .where(
                                    and(
                                        eq(j.id, items.jobId),
                                        leaseHeld(j, lease, now),
                                    ),
                                ),
                        ),
                    ),
                ),
            db
                .select({
                    jobId: j.id,
                    state: j.state,
                    attemptCount: j.attemptCount,
                    maxAttempts: j.maxAttempts,
                    availableAt: j.availableAt,
                    leaseExpiresAt: j.leaseExpiresAt,
                    // Batch rows are objects: both IDs need their own name.
                    itemId: sql<number>`${i.id}`.as('item_id'),
                    importId: i.importId,
                    userId: i.userId,
                    title: i.title,
                    customTitle: i.customTitle,
                    feedUrl: i.feedUrl,
                    normalizedFeedUrl: i.normalizedFeedUrl,
                    siteUrl: i.siteUrl,
                    categoryPathJson: i.categoryPathJson,
                })
                .from(j)
                .innerJoin(i, eq(i.jobId, j.id))
                .where(
                    and(
                        eq(j.operationId, input.operationId),
                        eq(j.kind, OPML_IMPORT_JOB_KIND),
                    ),
                ),
        ]);
        const claimed = changes(claimedJob);
        const itemClaimed = changes(claimedItem);
        if (claimed === 1 && itemClaimed === 1 && row !== undefined) {
            return {
                type: 'claimed' as const,
                claim: {
                    jobId: row.jobId,
                    attemptCount: row.attemptCount,
                    maxAttempts: row.maxAttempts,
                    importId: row.importId,
                    itemId: row.itemId,
                    userId: row.userId,
                    title: row.title,
                    customTitle: row.customTitle,
                    feedUrl: row.feedUrl,
                    normalizedFeedUrl: row.normalizedFeedUrl,
                    siteUrl: row.siteUrl,
                    operationId: input.operationId,
                    categoryPath: yield* parseJson(
                        'opml.claimJob',
                        row.categoryPathJson,
                        isCategoryPath,
                    ),
                    leaseOwner: input.owner,
                    leaseExpiresAt: row.leaseExpiresAt ?? leaseExpiresAt,
                },
            };
        }
        if (claimed !== 0 || itemClaimed !== 0) {
            return yield* invalid('opml.claimJob');
        }
        if (row === undefined) return { type: 'missing' as const };
        switch (row.state) {
            case 'succeeded':
            case 'canceled':
                return { type: 'completed' as const, state: row.state };
            case 'dead_lettered':
                return { type: 'dead' as const, state: row.state };
            case 'running':
                return {
                    type: 'busy' as const,
                    retryAt: row.leaseExpiresAt ?? now + 1_000,
                };
            default:
                return {
                    type: 'unavailable' as const,
                    retryAt: row.availableAt,
                };
        }
    });

    // The writes after the feed insert apply only when this item created
    // the feed's first refresh: its history row, without a job.
    const firstRefresh = (
        historyId: Placeholder | number,
        feedId: SQLiteColumn,
    ) =>
        exists(
            db
                .select({ one })
                .from(history)
                .where(
                    and(
                        eq(history.id, historyId),
                        eq(history.feedId, feedId),
                        isNull(history.jobId),
                    ),
                ),
        );
    const insertEntry = statement(
        db
            .insert(entries)
            .select(
                db
                    .select(
                        insertRow({
                            id: entryIdSequence.nextId,
                            feedId: f.id,
                            deduplicationKey: value(sql.placeholder('key')),
                            sourceId: value(sql.placeholder('sourceId')),
                            title: value(sql.placeholder('title')),
                            url: value(sql.placeholder('url')),
                            author: value(sql.placeholder('author')),
                            publishedAt: value(sql.placeholder('publishedAt')),
                            sourceUpdatedAt: value(
                                sql.placeholder('sourceUpdatedAt'),
                            ),
                            contentStatus: value(
                                sql.placeholder('contentStatus'),
                            ),
                            createdAt: value(sql.placeholder('now')),
                            updatedAt: value(sql.placeholder('now')),
                            searchIndexedAt: NULL,
                        }),
                    )
                    .from(entryIdSequence)
                    .innerJoin(f, eq(f.feedUrl, sql.placeholder('feedUrl')))
                    .where(
                        and(
                            eq(entryIdSequence.singleton, 1),
                            firstRefresh(sql.placeholder('historyId'), f.id),
                        ),
                    ),
            )
            .onConflictDoNothing({
                target: [entries.feedId, entries.deduplicationKey],
            }),
    );
    const insertContent = statement(
        db
            .insert(entryContents)
            .select(
                db
                    .select(
                        insertRow({
                            entryId: e.id,
                            contentHtml: value(sql.placeholder('html')),
                            contentHash: value(sql.placeholder('hash')),
                            encodedSizeBytes: value(sql.placeholder('size')),
                            createdAt: value(sql.placeholder('now')),
                            updatedAt: value(sql.placeholder('now')),
                        }),
                    )
                    .from(e)
                    .innerJoin(f, eq(f.id, e.feedId))
                    .where(
                        and(
                            eq(f.feedUrl, sql.placeholder('feedUrl')),
                            eq(e.deduplicationKey, sql.placeholder('key')),
                            firstRefresh(sql.placeholder('historyId'), f.id),
                        ),
                    ),
            )
            .onConflictDoNothing({ target: entryContents.entryId }),
    );

    /** One or two statements per entry of the feed's first refresh. */
    const entryStatements = (input: {
        readonly entries: readonly ProcessedRefreshEntry[];
        readonly feedUrl: string;
        readonly historyId: number;
        readonly now: number;
    }) =>
        Effect.gen(function* () {
            const { feedUrl, historyId, now } = input;
            const statements = [];
            for (const entry of input.entries) {
                const key = entry.deduplicationKey;
                statements.push(
                    insertEntry({
                        key,
                        sourceId: entry.sourceId,
                        title: entry.title,
                        url: entry.url,
                        author: entry.author,
                        publishedAt: entry.publishedAt,
                        sourceUpdatedAt: entry.sourceUpdatedAt,
                        contentStatus: entry.content.type,
                        now,
                        feedUrl,
                        historyId,
                    }),
                );
                if (entry.content.type !== 'stored') continue;
                const size = new TextEncoder().encode(
                    entry.content.html,
                ).byteLength;
                if (size > MAX_CONTENT_BYTES) {
                    return yield* invalid('opml.completeItem');
                }
                statements.push(
                    insertContent({
                        key,
                        html: entry.content.html,
                        hash: entry.content.hash,
                        size,
                        now,
                        feedUrl,
                        historyId,
                    }),
                );
            }
            return statements;
        });

    /**
     * Subscribes the item's user to its discovered feed, in one batch that
     * applies only while the consumer holds the job lease. The first item
     * to bring a feed stores its first refresh and entries; a feed that
     * already has entries or a successful refresh is left as it is. The
     * item ends `succeeded`, or `skipped` when the user already followed
     * the feed.
     */
    const completeItem = Effect.fn('opml.completeItem')(function* (input: {
        readonly claim: Lease & {
            readonly itemId: number;
            readonly importId: number;
            readonly userId: number;
            readonly customTitle: string | null;
        };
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
        const { claim, feedUrl, historyId, completedAt: now } = input;
        const leased = whileLeaseHeld(claim, now);
        const unchangedRefreshes = input.entries.length > 0 ? 0 : 1;
        const category = and(
            eq(c.userId, claim.userId),
            sql`${c.name} = ${input.categoryName} COLLATE NOCASE`,
        );
        const newEntries = yield* entryStatements({ ...input, now });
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
                                userId: value(claim.userId),
                                name: value(input.categoryName),
                                createdAt: value(now),
                                updatedAt: value(now),
                            }),
                        )
                        .from(j)
                        .where(leaseHeld(j, claim, now)),
                )
                .onConflictDoNothing({
                    target: [c.userId, sql`name COLLATE NOCASE`],
                }),
            db
                .insert(f)
                .select(
                    db
                        .select(
                            insertRow({
                                id: feedIdSequence.nextId,
                                name: value(input.feedName),
                                feedUrl: value(feedUrl),
                                siteUrl: value(input.siteUrl),
                                faviconUrl: value(input.faviconUrl),
                                faviconIsDark: NULL,
                                faviconUpdatedAt: NULL,
                                etag: value(input.etag),
                                lastModified: value(input.lastModified),
                                isGone: value(0),
                                consecutiveFailures: value(0),
                                lastAttemptAt: NULL,
                                lastSuccessfulRefreshAt: NULL,
                                latestEntryAt: NULL,
                                nextRefreshAt: value(input.nextRefreshAt),
                                lastErrorClass: NULL,
                                lastErrorMessage: NULL,
                                createdAt: value(now),
                                updatedAt: value(now),
                                lastFailedRefreshAt: NULL,
                                consecutiveNotFoundFailures: value(0),
                                faviconAssetHash: NULL,
                                consecutiveUnchangedRefreshes:
                                    value(unchangedRefreshes),
                                publisherRefreshIntervalMs: value(
                                    input.publisherRefreshIntervalMs ?? null,
                                ),
                                entryWindowTruncated: value(0),
                                feedFaviconUrl: value(input.faviconUrl),
                                movedToUrl: NULL,
                                entryCount: value(0),
                            }),
                        )
                        .from(feedIdSequence)
                        .where(and(eq(feedIdSequence.singleton, 1), leased)),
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
                            leased,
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
                    and(eq(f.feedUrl, feedUrl), firstRefresh(historyId, f.id)),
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
                                userId: value(claim.userId),
                                feedId: f.id,
                                categoryId: c.id,
                                customFeedName: value(claim.customTitle),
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
                        .where(and(eq(f.feedUrl, feedUrl), leased)),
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
                        eq(items.id, claim.itemId),
                        eq(items.operationId, claim.operationId),
                        eq(items.state, constant('running')),
                        isNull(items.completedAt),
                        leased,
                    ),
                ),
            recountImport(claim.importId, now),
            db
                .update(jobs)
                .set({
                    state: 'succeeded',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    completedAt: now,
                    updatedAt: now,
                })
                .where(leaseHeld(jobs, claim, now)),
            db
                .select({ state: items.state })
                .from(items)
                .where(eq(items.id, claim.itemId)),
        ]);

        const [newCategory, newFeed, firstHistory] = results;
        const entryResults = results.slice(3, 3 + newEntries.length);
        const [
            feedUpdate,
            historyUpdate,
            chart,
            subscription,
            item,
            progress,
            job,
            itemState,
        ] = results.slice(3 + newEntries.length);
        const bootstrapped = changes(firstHistory) === 1;
        if (
            changes(newCategory) > 1 ||
            ![0, 2].includes(changes(newFeed)) ||
            changes(firstHistory) > 1 ||
            (changes(newFeed) > 0 && !bootstrapped) ||
            changes(subscription) > 1 ||
            changes(item) !== 1 ||
            changes(progress) !== 1 ||
            changes(job) !== 1
        ) {
            return yield* new OpmlLeaseLostError({
                operationId: claim.operationId,
            });
        }
        if (
            // D1 counts rows changed by triggers too: an inserted entry
            // also advances the ID sequence and the feed's entry count.
            entryResults.some((result) =>
                bootstrapped
                    ? changes(result) < 1 || changes(result) > 3
                    : changes(result) !== 0,
            ) ||
            [feedUpdate, historyUpdate, chart].some(
                (result) => changes(result) !== (bootstrapped ? 1 : 0),
            )
        ) {
            return yield* invalid(operation);
        }
        const state = itemState?.results[0]?.state;
        if (state !== 'succeeded' && state !== 'skipped') {
            return yield* invalid(operation);
        }
        return { state };
    });

    /**
     * Records a failed attempt. A retryable failure with attempts left
     * makes the job due again at `retryAt`; any other failure is terminal
     * and dead-letters the job and its outbox message.
     */
    const recordFailure = Effect.fn('opml.recordFailure')(function* (input: {
        readonly claim: Lease & {
            readonly itemId: number;
            readonly importId: number;
            readonly jobId: number;
            readonly attemptCount: number;
            readonly maxAttempts: number;
        };
        readonly retryable: boolean;
        readonly retryAt: number;
        readonly errorClass: string;
        readonly errorMessage: string;
    }) {
        const { claim } = input;
        const now = yield* Clock.currentTimeMillis;
        const terminal =
            !input.retryable || claim.attemptCount >= claim.maxAttempts;
        const availableAt = terminal ? now : Math.max(now, input.retryAt);
        const errorClass = boundedText(
            input.errorClass,
            MAX_ERROR_CLASS_LENGTH,
        );
        const errorMessage = boundedText(
            input.errorMessage,
            MAX_ERROR_MESSAGE_LENGTH,
        );
        const results = yield* batch([
            db
                .update(items)
                .set({
                    state: 'failed',
                    completedAt: terminal ? now : null,
                    errorClass,
                    errorMessage,
                    updatedAt: now,
                })
                .where(
                    and(
                        eq(items.id, claim.itemId),
                        eq(items.operationId, claim.operationId),
                        eq(items.state, constant('running')),
                        isNull(items.completedAt),
                        whileLeaseHeld(claim, now),
                    ),
                ),
            recountImport(claim.importId, now),
            db
                .update(outbox)
                .set({
                    state: 'dead_lettered',
                    sentAt: null,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    lastErrorClass: errorClass,
                    lastErrorMessage: errorMessage,
                    updatedAt: now,
                })
                .where(
                    and(
                        // A retry keeps its message. Matching nothing keeps
                        // the batch in one shape.
                        terminal ? undefined : sql`0`,
                        eq(outbox.jobId, claim.jobId),
                        eq(outbox.topic, OPML_IMPORT_TOPIC),
                        ne(outbox.state, constant('dead_lettered')),
                        exists(
                            db
                                .select({ one })
                                .from(j)
                                .where(
                                    and(
                                        eq(j.id, claim.jobId),
                                        leaseHeld(j, claim, now),
                                    ),
                                ),
                        ),
                    ),
                ),
            db
                .update(jobs)
                .set({
                    state: terminal ? 'dead_lettered' : 'failed',
                    availableAt,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    completedAt: terminal ? now : null,
                    lastErrorClass: errorClass,
                    lastErrorMessage: errorMessage,
                    updatedAt: now,
                })
                .where(leaseHeld(jobs, claim, now)),
        ]);
        const [item, progress, message, job] = results.map(changes);
        if (
            item !== 1 ||
            progress !== 1 ||
            message !== (terminal ? 1 : 0) ||
            job !== 1
        ) {
            return yield* new OpmlLeaseLostError({
                operationId: claim.operationId,
            });
        }
        return { terminal, availableAt: terminal ? null : availableAt };
    });

    /**
     * Fails the jobs whose consumer lease expired: each retries, or is
     * dead-lettered when out of attempts. One batch per job.
     */
    const recoverStaleJobs = Effect.fn('opml.recoverStaleJobs')(function* (
        limit: number,
    ) {
        const now = yield* Clock.currentTimeMillis;
        const stale = yield* query(
            db
                .select({
                    operationId: j.operationId,
                    importId: i.importId,
                    itemId: i.id,
                })
                .from(j)
                .innerJoin(i, eq(i.jobId, j.id))
                .where(
                    and(
                        eq(j.kind, OPML_IMPORT_JOB_KIND),
                        eq(j.state, constant('running')),
                        lte(j.leaseExpiresAt, now),
                    ),
                )
                .orderBy(j.leaseExpiresAt, j.id)
                .limit(boundedLimit(limit, MAX_RECOVERY_BATCH)),
        );
        const exhausted = sql`${jobs.attemptCount} >= ${jobs.maxAttempts}`;
        const staleLease = 'stale_lease';
        const leaseExpired = 'Worker lease expired';
        let recovered = 0;
        for (const job of stale) {
            const isJob = eq(jobs.operationId, job.operationId);
            const results = yield* batch([
                db
                    .update(jobs)
                    .set({
                        state: sql`CASE WHEN ${exhausted} THEN 'dead_lettered' ELSE 'failed' END`,
                        availableAt: now,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        completedAt: sql`CASE WHEN ${exhausted} THEN ${now} ELSE NULL END`,
                        lastErrorClass: staleLease,
                        lastErrorMessage: leaseExpired,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            isJob,
                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                            eq(jobs.state, constant('running')),
                            lte(jobs.leaseExpiresAt, now),
                        ),
                    ),
                db
                    .update(items)
                    .set({
                        state: 'failed',
                        completedAt: sql`CASE WHEN (${db
                            .select({ state: jobs.state })
                            .from(jobs)
                            .where(
                                isJob,
                            )}) = 'dead_lettered' THEN ${now} ELSE NULL END`,
                        errorClass: staleLease,
                        errorMessage: leaseExpired,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(items.id, job.itemId),
                            eq(items.state, constant('running')),
                        ),
                    ),
                recountImport(job.importId, now),
                db
                    .update(outbox)
                    .set({
                        state: 'dead_lettered',
                        sentAt: null,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        lastErrorClass: staleLease,
                        lastErrorMessage: leaseExpired,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(outbox.topic, OPML_IMPORT_TOPIC),
                            ne(outbox.state, constant('dead_lettered')),
                            eq(
                                outbox.jobId,
                                db
                                    .select({ id: jobs.id })
                                    .from(jobs)
                                    .where(
                                        and(
                                            isJob,
                                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                                            eq(
                                                jobs.state,
                                                constant('dead_lettered'),
                                            ),
                                            eq(jobs.lastErrorClass, staleLease),
                                            eq(jobs.updatedAt, now),
                                        ),
                                    ),
                            ),
                        ),
                    ),
            ]);
            const [failedJob, , , deadMessage] = results.map(changes);
            if (failedJob > 1 || deadMessage > 1) {
                return yield* invalid('opml.recoverStaleJobs');
            }
            if (failedJob === 1) recovered += 1;
        }
        return recovered;
    });

    /**
     * Repairs imports that stalled before `staleBefore`: a creation that
     * never finished fails, and a sent message whose job never ran is
     * sent again, or dead-lettered after MAX_OUTBOX_ATTEMPTS sends.
     */
    const recoverActiveImports = Effect.fn('opml.recoverActiveImports')(
        function* (staleBefore: number, limit: number) {
            const now = yield* Clock.currentTimeMillis;
            const recoveryLimit = boundedLimit(limit, MAX_RECOVERY_BATCH);
            const exhausted = 'queue_redrive_exhausted';
            const lost = 'queue_delivery_lost';
            const outOfAttempts = sql`${outbox.attemptCount} + 1 >= ${MAX_OUTBOX_ATTEMPTS}`;
            // The messages the second statement dead-lettered or made
            // pending again, found through outbox_messages_dead_lettered
            // and outbox_messages_pending. Starting from jobs would read
            // every job on each run.
            const redriven = (
                state: 'dead_lettered' | 'pending',
                errorClass: string,
            ) =>
                and(
                    eq(o.topic, OPML_IMPORT_TOPIC),
                    eq(o.state, constant(state)),
                    state === 'pending' ? eq(o.availableAt, now) : undefined,
                    eq(o.updatedAt, now),
                    eq(o.lastErrorClass, constant(errorClass)),
                );
            const redrivenJobIds = (
                state: 'dead_lettered' | 'pending',
                errorClass: string,
            ) =>
                db
                    .select({ jobId: o.jobId })
                    .from(o)
                    .where(redriven(state, errorClass));
            const redrivenJobs = (
                state: 'dead_lettered' | 'pending',
                errorClass: string,
            ) =>
                db
                    .select({ id: j.id })
                    .from(o)
                    .innerJoin(j, eq(j.id, o.jobId))
                    .where(
                        and(
                            redriven(state, errorClass),
                            eq(j.kind, OPML_IMPORT_JOB_KIND),
                            eq(j.state, constant(state)),
                            eq(j.updatedAt, now),
                            eq(j.lastErrorClass, constant(errorClass)),
                        ),
                    );
            const [failedImports, , , , , requeuedJobs] = yield* batch([
                db
                    .update(imports)
                    .set({
                        state: 'failed',
                        completedAt: now,
                        errorClass: 'incomplete_creation',
                        errorMessage: 'Import creation did not complete',
                        updatedAt: now,
                    })
                    .where(
                        inArray(
                            imports.id,
                            db
                                .select({ id: p.id })
                                .from(p)
                                .where(
                                    and(
                                        eq(p.state, constant('pending')),
                                        lte(p.updatedAt, staleBefore),
                                    ),
                                )
                                .orderBy(p.updatedAt, p.id)
                                .limit(recoveryLimit),
                        ),
                    ),
                db
                    .update(outbox)
                    .set({
                        state: sql`CASE WHEN ${outOfAttempts} THEN 'dead_lettered' ELSE 'pending' END`,
                        attemptCount: sql`${outbox.attemptCount} + 1`,
                        sentAt: null,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        availableAt: now,
                        lastErrorClass: sql`CASE WHEN ${outOfAttempts} THEN ${constant(exhausted)} ELSE ${constant(lost)} END`,
                        lastErrorMessage: DELIVERY_LOST,
                        updatedAt: now,
                    })
                    .where(
                        inArray(
                            outbox.id,
                            db
                                .select({ id: o.id })
                                .from(o)
                                .innerJoin(j, eq(j.id, o.jobId))
                                .innerJoin(i, eq(i.jobId, j.id))
                                .innerJoin(p, eq(p.id, i.importId))
                                .where(
                                    and(
                                        eq(o.topic, OPML_IMPORT_TOPIC),
                                        eq(j.kind, OPML_IMPORT_JOB_KIND),
                                        eq(p.state, constant('processing')),
                                        isNull(i.completedAt),
                                        isOneOf(j.state, [
                                            'pending',
                                            'queued',
                                            'failed',
                                        ]),
                                        lte(j.updatedAt, staleBefore),
                                        eq(o.state, constant('sent')),
                                    ),
                                )
                                .orderBy(j.updatedAt, j.id)
                                .limit(recoveryLimit),
                        ),
                    ),
                db
                    .update(jobs)
                    .set({
                        state: 'dead_lettered',
                        completedAt: now,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        lastErrorClass: exhausted,
                        lastErrorMessage: DELIVERY_LOST,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(
                                jobs.id,
                                redrivenJobIds('dead_lettered', exhausted),
                            ),
                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                            isNoneOf(jobs.state, TERMINAL_JOB_STATES),
                        ),
                    ),
                db
                    .update(items)
                    .set({
                        state: 'failed',
                        completedAt: now,
                        errorClass: exhausted,
                        errorMessage: DELIVERY_LOST,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            isNull(items.completedAt),
                            inArray(
                                items.jobId,
                                redrivenJobs('dead_lettered', exhausted),
                            ),
                        ),
                    ),
                recountImports(
                    inArray(
                        imports.id,
                        db
                            .selectDistinct({ importId: i.importId })
                            .from(i)
                            .where(
                                inArray(
                                    i.jobId,
                                    redrivenJobs('dead_lettered', exhausted),
                                ),
                            ),
                    ),
                    now,
                ),
                db
                    .update(jobs)
                    .set({
                        state: 'pending',
                        availableAt: now,
                        completedAt: null,
                        lastErrorClass: lost,
                        lastErrorMessage: DELIVERY_LOST,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            inArray(jobs.id, redrivenJobIds('pending', lost)),
                            eq(jobs.kind, OPML_IMPORT_JOB_KIND),
                            isOneOf(jobs.state, [
                                'pending',
                                'queued',
                                'failed',
                            ]),
                        ),
                    ),
                db
                    .update(items)
                    .set({
                        state: 'pending',
                        completedAt: null,
                        errorClass: lost,
                        errorMessage: DELIVERY_LOST,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            isNull(items.completedAt),
                            inArray(items.jobId, redrivenJobs('pending', lost)),
                        ),
                    ),
            ]);
            return {
                imports: changes(failedImports),
                jobs: changes(requeuedJobs),
            };
        },
    );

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

        leaseOutbox,
        markDispatchedBatch,
        releaseOutboxBatch,
        claimJob,
        completeItem,
        recordFailure,
        recoverStaleJobs,
        recoverActiveImports,
    };
});

export class OpmlRepository extends Context.Service<OpmlRepository>()(
    'larafeed/OpmlRepository',
    { make },
) {
    static readonly layer = Layer.effect(OpmlRepository, make);
}
