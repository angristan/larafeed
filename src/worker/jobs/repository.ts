import {
    and,
    count,
    eq,
    exists,
    gte,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    max,
    ne,
    notExists,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer, Schema } from 'effect';

import { Database, inIds, insertRow, NULL, value } from '../db/database';
import {
    chartDailyRefreshes,
    entries,
    entryContents,
    entryIdSequence,
    entryInteractions,
    feedRefreshes,
    feedSubscriptions,
    feeds,
    jobs,
    outboxMessages,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { MAX_PUBLISHER_REFRESH_INTERVAL_MS } from '../feeds/limits';
import type { D1 } from '../infrastructure/d1';
import { parseStoredFilterRules } from '../subscriptions/filter';
import { RefreshLeaseLostError } from './errors';
import {
    type CommitRefreshInput,
    type CreateRefreshJobInput,
    DEFAULT_REFRESH_INTERVAL_MS,
    FAILED_REFRESH_BACKOFF_MS,
    FEED_REFRESH_JOB_KIND,
    FEED_REFRESH_TOPIC,
    GONE_AFTER_NOT_FOUND_REFRESHES,
    type LeasedOutboxMessage,
    MAX_CONTENT_BYTES,
    MAX_DUE_FEEDS,
    MAX_ERROR_CLASS_LENGTH,
    MAX_ERROR_MESSAGE_LENGTH,
    MAX_HISTORY_CLEANUP,
    MAX_OUTBOX_ATTEMPTS,
    MAX_OUTBOX_MESSAGES,
    MAX_TERMINAL_JOB_CLEANUP,
    type RecordRefreshFailureInput,
    type RefreshJob,
    type RefreshJobClaim,
    UNCHANGED_REFRESH_INTERVALS_MS,
} from './types';

const SafeId = Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const JobPayload = Schema.fromJsonString(
    Schema.Struct({
        feedId: SafeId,
        trigger: Schema.Literals(['manual', 'scheduled']),
    }),
);
const QueuePayload = Schema.fromJsonString(
    Schema.Struct({ operationId: Schema.NonEmptyString }),
);
const SubscriptionFilters = Schema.fromJsonString(
    Schema.Array(
        Schema.Struct({
            userId: SafeId,
            filterRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
            rulesJson: Schema.String,
        }),
    ),
);

/** Decodes JSON the repository wrote itself; a mismatch is a bug. */
const decode =
    <S extends Schema.ConstraintDecoder<unknown>>(
        schema: S,
        operation: string,
    ) =>
    (json: string) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(
            Effect.mapError(() => new InvariantError({ operation })),
        );

const j = jobs;
const o = outboxMessages;
const f = feeds;
const e = entries;
const ec = entryContents;
const ei = entryInteractions;
const fr = feedRefreshes;
const fs = feedSubscriptions;
const daily = chartDailyRefreshes;
/** The job whose lease a statement checks. */
const lease = alias(jobs, 'j');
const other = alias(jobs, 'other');
const leased = alias(outboxMessages, 'o');
const current = alias(feedSubscriptions, 'current_fs');
const one = sql`1`;

/**
 * A constant as SQL text instead of a bound value. The partial indexes on
 * `jobs` and `outbox_messages` filter on `kind` and `state`, and SQLite uses
 * them only when the query names the same constants.
 */
const literal = (text: string) => sql.raw(`'${text}'`);
const KIND = literal(FEED_REFRESH_JOB_KIND);
const isIn = (column: SQLiteColumn, values: readonly string[]) =>
    inArray(column, values.map(literal));
const ACTIVE_STATES = ['pending', 'queued', 'running', 'failed'];
const TERMINAL_STATES = ['succeeded', 'dead_lettered', 'canceled'];

/** `jobs` or one of its aliases. */
type Jobs = Record<keyof typeof jobs.$inferSelect, SQLiteColumn>;
/** The expression of the jobs_feed_refresh_active_feed index. */
const activeFeedId = (table: Jobs) =>
    sql<number>`CAST(json_extract(${table.payloadJson}, '$.feedId') AS INTEGER)`;
const payloadFeedId = (table: Jobs) =>
    sql<number>`json_extract(${table.payloadJson}, '$.feedId')`;
const isScheduled = (table: Jobs) =>
    sql`json_extract(${table.payloadJson}, '$.trigger') = 'scheduled'`;
const excluded = (column: string) => sql.raw(`excluded.${column}`);
/**
 * Drizzle drops the table name of the columns at the top level of a select
 * field when the select reads one table. Nesting the SQL keeps them
 * qualified, which a field that reads another table needs.
 */
const qualified = (expression: SQL) => sql`${expression}`;
const differs = (column: string, stored: SQLiteColumn) =>
    sql`${excluded(column)} IS NOT ${stored}`;

const jobFields = {
    id: j.id,
    operationId: j.operationId,
    payloadJson: j.payloadJson,
    state: j.state,
    attemptCount: j.attemptCount,
    maxAttempts: j.maxAttempts,
    availableAt: j.availableAt,
    leaseExpiresAt: j.leaseExpiresAt,
};
type JobRow = Pick<typeof jobs.$inferSelect, keyof typeof jobFields>;

const boundedLimit = (limit: number, maximum: number) =>
    Math.max(1, Math.min(maximum, Math.trunc(limit)));
const boundedText = (text: string, maximum: number) =>
    (text.trim() || 'unknown').slice(0, maximum);
const errorFields = (errorClass: string, errorMessage: string) => ({
    lastErrorClass: boundedText(errorClass, MAX_ERROR_CLASS_LENGTH),
    lastErrorMessage: boundedText(errorMessage, MAX_ERROR_MESSAGE_LENGTH),
});
const changes = (result: D1Result) => result.meta.changes;
const hex = (bytes: Uint8Array) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();

/** The claim still holds the lease of the job in `table` at `now`. */
const holdsLease = (
    table: Jobs,
    claim: Pick<RefreshJobClaim, 'operationId' | 'leaseOwner'>,
    now: number,
) =>
    and(
        eq(table.operationId, claim.operationId),
        eq(table.kind, KIND),
        eq(table.state, literal('running')),
        eq(table.leaseOwner, claim.leaseOwner),
        gte(table.leaseExpiresAt, now),
    );

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const toJob = Effect.fnUntraced(function* (row: JobRow, operation: string) {
        const payload = yield* decode(JobPayload, operation)(row.payloadJson);
        return {
            id: row.id,
            operationId: row.operationId,
            feedId: payload.feedId,
            trigger: payload.trigger,
            state: row.state,
            attemptCount: row.attemptCount,
            maxAttempts: row.maxAttempts,
            availableAt: row.availableAt,
        } satisfies RefreshJob;
    });

    /**
     * Adds the history row the previous statement inserted to the daily
     * counters. `changes() = 1` skips it when that insert changed nothing.
     */
    const countDailyRefresh = (historyId: number, successful: boolean) =>
        db
            .insert(daily)
            .select(
                db
                    .select(
                        insertRow({
                            feedId: fr.feedId,
                            dayStart: sql<number>`${fr.refreshedAt} - (${fr.refreshedAt} % 86400000)`,
                            attemptsCount: value(1),
                            successesCount: value(successful ? 1 : 0),
                            failuresCount: value(successful ? 0 : 1),
                            entriesCreatedCount: fr.entriesCreated,
                            createdAt: fr.refreshedAt,
                            updatedAt: fr.refreshedAt,
                        }),
                    )
                    .from(fr)
                    .where(and(eq(fr.id, historyId), sql`changes() = 1`)),
            )
            .onConflictDoUpdate({
                target: [daily.feedId, daily.dayStart],
                set: {
                    attemptsCount: sql`${daily.attemptsCount} + 1`,
                    successesCount: sql`${daily.successesCount} + ${excluded('successes_count')}`,
                    failuresCount: sql`${daily.failuresCount} + ${excluded('failures_count')}`,
                    entriesCreatedCount: sql`${daily.entriesCreatedCount} + ${excluded('entries_created_count')}`,
                    updatedAt: excluded('updated_at'),
                },
            });

    /**
     * Creates the job and its outbox row unless the operation ID exists, the
     * feed has an active refresh, or a manual refresh is in its cooldown.
     */
    const createRefreshJob = Effect.fn('jobs.createRefreshJob')(function* (
        input: CreateRefreshJobInput,
    ) {
        const operation = 'jobs.createRefreshJob';
        const { now } = input;
        const cooldownMs = Math.max(0, Math.trunc(input.manualCooldownMs ?? 0));
        const queuePayload = JSON.stringify({ operationId: input.operationId });
        const active = alias(jobs, 'active');
        const existing = alias(outboxMessages, 'existing');
        const isActive = (table: Jobs) =>
            and(eq(table.kind, KIND), isIn(table.state, ACTIVE_STATES));
        const requested = and(
            eq(j.operationId, input.operationId),
            eq(j.kind, FEED_REFRESH_JOB_KIND),
        );

        const [created, , [requestedJob], [activeJob], [feed], [outbox]] =
            yield* batch([
                db
                    .insert(j)
                    .select(
                        db
                            .select(
                                insertRow({
                                    id: value(input.jobId),
                                    operationId: value(input.operationId),
                                    kind: value(FEED_REFRESH_JOB_KIND),
                                    state: value('pending' as const),
                                    payloadJson: value(
                                        JSON.stringify({
                                            feedId: input.feedId,
                                            trigger: input.trigger,
                                        }),
                                    ),
                                    attemptCount: value(0),
                                    maxAttempts: value(input.maxAttempts),
                                    availableAt: value(now),
                                    leaseOwner: NULL,
                                    leaseExpiresAt: NULL,
                                    startedAt: NULL,
                                    completedAt: NULL,
                                    lastErrorClass: NULL,
                                    lastErrorMessage: NULL,
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(f)
                            .where(
                                and(
                                    eq(f.id, input.feedId),
                                    cooldownMs === 0
                                        ? undefined
                                        : or(
                                              isNull(f.lastSuccessfulRefreshAt),
                                              lte(
                                                  f.lastSuccessfulRefreshAt,
                                                  Math.max(0, now - cooldownMs),
                                              ),
                                          ),
                                    notExists(
                                        db
                                            .select({ one })
                                            .from(active)
                                            .where(
                                                and(
                                                    isActive(active),
                                                    eq(
                                                        activeFeedId(active),
                                                        f.id,
                                                    ),
                                                ),
                                            ),
                                    ),
                                ),
                            ),
                    )
                    .onConflictDoNothing({ target: j.operationId }),
                db.insert(o).select(
                    db
                        .select(
                            insertRow({
                                id: value(input.outboxId),
                                jobId: j.id,
                                topic: value(FEED_REFRESH_TOPIC),
                                payloadJson: value(queuePayload),
                                state: value('pending' as const),
                                attemptCount: value(0),
                                availableAt: value(now),
                                leaseOwner: NULL,
                                leaseExpiresAt: NULL,
                                sentAt: NULL,
                                lastErrorClass: NULL,
                                lastErrorMessage: NULL,
                                createdAt: value(now),
                                updatedAt: value(now),
                            }),
                        )
                        .from(j)
                        .where(
                            and(
                                requested,
                                notExists(
                                    db
                                        .select({ one })
                                        .from(existing)
                                        .where(eq(existing.jobId, j.id)),
                                ),
                            ),
                        ),
                ),
                db.select(jobFields).from(j).where(requested),
                db
                    .select(jobFields)
                    .from(j)
                    .where(and(isActive(j), eq(activeFeedId(j), input.feedId)))
                    .orderBy(j.updatedAt, j.id)
                    .limit(1),
                db
                    .select({
                        lastSuccessfulRefreshAt: f.lastSuccessfulRefreshAt,
                    })
                    .from(f)
                    .where(eq(f.id, input.feedId)),
                db
                    .select({ count: count() })
                    .from(leased)
                    .innerJoin(j, eq(j.id, leased.jobId))
                    .where(
                        and(
                            requested,
                            eq(leased.topic, FEED_REFRESH_TOPIC),
                            eq(leased.payloadJson, queuePayload),
                        ),
                    ),
            ]);
        if (feed === undefined) return yield* new NotFound();
        if (requestedJob !== undefined) {
            const job = yield* toJob(requestedJob, operation);
            // The operation ID must name this command, with one outbox row.
            if (
                job.feedId !== input.feedId ||
                job.trigger !== input.trigger ||
                outbox?.count !== 1
            ) {
                return yield* new InvariantError({ operation });
            }
            return {
                type: changes(created) === 1 ? 'created' : 'idempotent',
                job,
            } as const;
        }
        const lastSuccess = feed.lastSuccessfulRefreshAt;
        if (
            cooldownMs > 0 &&
            lastSuccess !== null &&
            lastSuccess > now - cooldownMs
        ) {
            return {
                type: 'cooldown',
                retryAt: lastSuccess + cooldownMs,
            } as const;
        }
        if (activeJob !== undefined) {
            return {
                type: 'active',
                job: yield* toJob(activeJob, operation),
            } as const;
        }
        return yield* new InvariantError({ operation });
    });

    const listDueFeeds = (now: number, limit: number) =>
        query(
            db
                .select({ id: f.id, nextRefreshAt: f.nextRefreshAt })
                .from(f)
                .where(lte(f.nextRefreshAt, now))
                .orderBy(f.nextRefreshAt, f.id)
                .limit(boundedLimit(limit, MAX_DUE_FEEDS)),
        );

    /**
     * Returns expired outbox leases to the pending state, then leases the
     * next due messages to `owner`, in one batch.
     */
    const leaseOutbox = Effect.fn('jobs.leaseOutbox')(function* (input: {
        readonly owner: string;
        readonly now: number;
        readonly leaseMs: number;
        readonly limit: number;
        readonly operationId?: string;
    }) {
        const { now, owner } = input;
        const leaseExpiresAt = now + Math.max(1, input.leaseMs);
        const firstMessages = (where: SQL | undefined, order: SQLiteColumn) =>
            inArray(
                o.id,
                db
                    .select({ id: leased.id })
                    .from(leased)
                    .innerJoin(lease, eq(lease.id, leased.jobId))
                    .where(
                        and(
                            eq(leased.topic, FEED_REFRESH_TOPIC),
                            eq(lease.kind, FEED_REFRESH_JOB_KIND),
                            input.operationId === undefined
                                ? undefined
                                : eq(lease.operationId, input.operationId),
                            where,
                        ),
                    )
                    .orderBy(order, leased.id)
                    .limit(boundedLimit(input.limit, MAX_OUTBOX_MESSAGES)),
            );

        const [, rows] = yield* batch([
            db
                .update(o)
                .set({
                    state: 'pending',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    availableAt: sql`MIN(${o.availableAt}, ${now})`,
                    updatedAt: now,
                })
                .where(
                    firstMessages(
                        and(
                            eq(leased.state, literal('leased')),
                            lte(leased.leaseExpiresAt, now),
                        ),
                        leased.leaseExpiresAt,
                    ),
                ),
            db
                .update(o)
                .set({
                    state: 'leased',
                    leaseOwner: owner,
                    leaseExpiresAt,
                    updatedAt: now,
                })
                .where(
                    firstMessages(
                        and(
                            eq(leased.state, literal('pending')),
                            lte(leased.availableAt, now),
                        ),
                        leased.availableAt,
                    ),
                )
                .returning({
                    id: o.id,
                    jobId: o.jobId,
                    payloadJson: o.payloadJson,
                    attemptCount: o.attemptCount,
                }),
        ]);
        return yield* Effect.forEach(
            rows,
            Effect.fnUntraced(function* (row) {
                const { operationId } = yield* decode(
                    QueuePayload,
                    'jobs.leaseOutbox',
                )(row.payloadJson);
                return {
                    id: row.id,
                    jobId: row.jobId,
                    operationId,
                    attemptCount: row.attemptCount,
                    leaseOwner: owner,
                    leaseExpiresAt,
                } satisfies LeasedOutboxMessage;
            }),
        );
    });

    /** The job of `message` and its outbox row, as `markDispatched` and `releaseOutbox` expect them. */
    const ofMessage = (message: LeasedOutboxMessage) =>
        and(
            eq(j.id, message.jobId),
            eq(j.operationId, message.operationId),
            eq(j.kind, FEED_REFRESH_JOB_KIND),
            isIn(j.state, ['pending', 'failed']),
        );
    const outboxRow = (message: LeasedOutboxMessage, state: SQL) =>
        exists(
            db
                .select({ one })
                .from(leased)
                .where(
                    and(
                        eq(leased.id, message.id),
                        eq(leased.jobId, j.id),
                        eq(leased.topic, FEED_REFRESH_TOPIC),
                        state,
                    ),
                ),
        );
    /** The outbox row of `message` is still leased by its owner at `now`. */
    const stillLeased = (message: LeasedOutboxMessage, now: number) =>
        and(
            eq(o.id, message.id),
            eq(o.jobId, message.jobId),
            eq(o.topic, FEED_REFRESH_TOPIC),
            eq(o.state, literal('leased')),
            eq(o.leaseOwner, message.leaseOwner),
            gte(o.leaseExpiresAt, now),
            exists(
                db
                    .select({ one })
                    .from(lease)
                    .where(
                        and(
                            eq(lease.id, o.jobId),
                            eq(lease.operationId, message.operationId),
                            eq(lease.kind, FEED_REFRESH_JOB_KIND),
                        ),
                    ),
            ),
        );

    const markDispatched = Effect.fn('jobs.markDispatched')(function* (
        message: LeasedOutboxMessage,
        now: number,
    ) {
        const [, sent] = yield* batch([
            db
                .update(j)
                .set({ state: 'queued', updatedAt: now })
                .where(
                    and(
                        ofMessage(message),
                        outboxRow(
                            message,
                            and(
                                eq(leased.state, literal('leased')),
                                eq(leased.leaseOwner, message.leaseOwner),
                                gte(leased.leaseExpiresAt, now),
                            ) as SQL,
                        ),
                    ),
                ),
            db
                .update(o)
                .set({
                    state: 'sent',
                    sentAt: now,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    updatedAt: now,
                })
                .where(stillLeased(message, now)),
        ]);
        if (changes(sent) !== 1) {
            return yield* new InvariantError({
                operation: 'jobs.markDispatched',
            });
        }
    });

    /**
     * Gives a message back after a failed send. At MAX_OUTBOX_ATTEMPTS the
     * message and its job are dead-lettered, and a scheduled feed moves on
     * to its next slot.
     */
    const releaseOutbox = Effect.fn('jobs.releaseOutbox')(function* (input: {
        readonly message: LeasedOutboxMessage;
        readonly now: number;
        readonly availableAt: number;
        readonly errorClass: string;
        readonly errorMessage: string;
    }) {
        const { message, now } = input;
        const availableAt = Math.max(now, input.availableAt);
        const errors = errorFields(input.errorClass, input.errorMessage);
        const [released] = yield* batch([
            db
                .update(o)
                .set({
                    state: sql`CASE WHEN ${o.attemptCount} + 1 >= ${MAX_OUTBOX_ATTEMPTS} THEN 'dead_lettered' ELSE 'pending' END`,
                    attemptCount: sql`${o.attemptCount} + 1`,
                    availableAt,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    ...errors,
                    updatedAt: now,
                })
                .where(stillLeased(message, now)),
            db
                .update(j)
                .set({
                    state: 'dead_lettered',
                    completedAt: now,
                    ...errors,
                    updatedAt: now,
                })
                .where(
                    and(
                        ofMessage(message),
                        outboxRow(
                            message,
                            eq(leased.state, literal('dead_lettered')),
                        ),
                    ),
                ),
            db
                .update(f)
                .set({
                    nextRefreshAt: sql`MAX(${f.nextRefreshAt} + 1, ${availableAt})`,
                    updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                })
                .where(
                    eq(
                        f.id,
                        db
                            .select({ feedId: payloadFeedId(lease) })
                            .from(lease)
                            .innerJoin(leased, eq(leased.jobId, lease.id))
                            .where(
                                and(
                                    eq(lease.id, message.jobId),
                                    eq(lease.operationId, message.operationId),
                                    eq(lease.kind, FEED_REFRESH_JOB_KIND),
                                    eq(leased.id, message.id),
                                    eq(leased.topic, FEED_REFRESH_TOPIC),
                                    eq(lease.state, literal('dead_lettered')),
                                    eq(leased.state, literal('dead_lettered')),
                                    isScheduled(lease),
                                ),
                            ),
                    ),
                ),
        ]);
        if (changes(released) !== 1) {
            return yield* new InvariantError({
                operation: 'jobs.releaseOutbox',
            });
        }
    });

    const claimRefreshJob = Effect.fn('jobs.claimRefreshJob')(
        function* (input: {
            readonly operationId: string;
            readonly owner: string;
            readonly now: number;
            readonly leaseMs: number;
        }) {
            const operation = 'jobs.claimRefreshJob';
            const { now } = input;
            const leaseExpiresAt = now + Math.max(1, input.leaseMs);
            const thisJob = and(
                eq(j.operationId, input.operationId),
                eq(j.kind, FEED_REFRESH_JOB_KIND),
            );
            const [claimed] = yield* query(
                db
                    .update(j)
                    .set({
                        state: 'running',
                        attemptCount: sql`${j.attemptCount} + 1`,
                        leaseOwner: input.owner,
                        leaseExpiresAt,
                        startedAt: sql`COALESCE(${j.startedAt}, ${now})`,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            thisJob,
                            isIn(j.state, ['pending', 'queued', 'failed']),
                            lte(j.availableAt, now),
                            lt(j.attemptCount, j.maxAttempts),
                            // One refresh of a feed runs at a time.
                            notExists(
                                db
                                    .select({ one })
                                    .from(other)
                                    .where(
                                        and(
                                            ne(other.id, j.id),
                                            eq(
                                                other.kind,
                                                FEED_REFRESH_JOB_KIND,
                                            ),
                                            eq(other.state, literal('running')),
                                            eq(
                                                payloadFeedId(other),
                                                payloadFeedId(j),
                                            ),
                                        ),
                                    ),
                            ),
                        ),
                    )
                    .returning(jobFields),
            );
            if (claimed !== undefined) {
                const job = yield* toJob(claimed, operation);
                return {
                    type: 'claimed',
                    claim: {
                        jobId: job.id,
                        operationId: job.operationId,
                        feedId: job.feedId,
                        trigger: job.trigger,
                        attemptCount: job.attemptCount,
                        maxAttempts: job.maxAttempts,
                        leaseOwner: input.owner,
                        leaseExpiresAt,
                    } satisfies RefreshJobClaim,
                } as const;
            }

            const [row] = yield* query(
                db.select(jobFields).from(j).where(thisJob),
            );
            if (row === undefined) return { type: 'missing' } as const;
            const job = yield* toJob(row, operation);
            switch (job.state) {
                case 'succeeded':
                case 'canceled':
                    return { type: 'completed', state: job.state } as const;
                case 'dead_lettered':
                    return { type: 'dead', state: job.state } as const;
                case 'running':
                    return {
                        type: 'busy',
                        retryAt: row.leaseExpiresAt ?? now + 1_000,
                    } as const;
            }
            const [competing] = yield* query(
                db
                    .select({ retryAt: max(j.leaseExpiresAt) })
                    .from(j)
                    .where(
                        and(
                            ne(j.id, job.id),
                            eq(j.kind, FEED_REFRESH_JOB_KIND),
                            eq(j.state, literal('running')),
                            eq(payloadFeedId(j), job.feedId),
                        ),
                    ),
            );
            const retryAt = competing?.retryAt ?? null;
            if (retryAt !== null && retryAt > now) {
                return { type: 'busy', retryAt } as const;
            }
            return { type: 'unavailable', retryAt: job.availableAt } as const;
        },
    );

    /** Reads what the processor needs, if the claim still holds the lease. */
    const loadFeedInput = Effect.fn('jobs.loadFeedInput')(function* (
        claim: RefreshJobClaim,
        now: number,
    ) {
        const filters = db
            .select({
                filters: sql`json_group_array(json_object('userId', ${fs.userId}, 'filterRevision', ${fs.filterRevision}, 'rulesJson', ${fs.filterRulesJson}))`,
            })
            .from(fs)
            .where(and(eq(fs.feedId, f.id), isNotNull(fs.filterRulesJson)));
        const [row] = yield* query(
            db
                .select({
                    feedUrl: f.feedUrl,
                    siteUrl: f.siteUrl,
                    etag: f.etag,
                    lastModified: f.lastModified,
                    filtersJson: sql<string>`COALESCE(${filters}, '[]')`,
                })
                .from(lease)
                .innerJoin(f, eq(f.id, payloadFeedId(lease)))
                .where(
                    and(holdsLease(lease, claim, now), eq(f.id, claim.feedId)),
                ),
        );
        if (row === undefined) {
            return yield* new RefreshLeaseLostError({
                operationId: claim.operationId,
            });
        }
        const subscriptionFilters = yield* decode(
            SubscriptionFilters,
            'jobs.loadFeedInput',
        )(row.filtersJson);
        return {
            ...claim,
            feedUrl: row.feedUrl,
            siteUrl: row.siteUrl,
            etag: row.etag,
            lastModified: row.lastModified,
            subscriptionFilters: subscriptionFilters.map((filter) => ({
                userId: filter.userId,
                filterRevision: filter.filterRevision,
                rules: parseStoredFilterRules(filter.rulesJson),
            })),
        };
    });

    /** Returns whether the claim still held the lease it released. */
    const releaseRefreshJobLease = (input: {
        readonly claim: RefreshJobClaim;
        readonly now: number;
        readonly availableAt: number;
        readonly errorClass: string;
        readonly errorMessage: string;
    }) =>
        query(
            db
                .update(j)
                .set({
                    state: 'failed',
                    availableAt: input.availableAt,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    ...errorFields(input.errorClass, input.errorMessage),
                    updatedAt: input.now,
                })
                .where(
                    and(
                        eq(j.operationId, input.claim.operationId),
                        eq(j.kind, FEED_REFRESH_JOB_KIND),
                        eq(j.state, literal('running')),
                        eq(j.leaseOwner, input.claim.leaseOwner),
                    ),
                ),
        ).pipe(Effect.map((result) => changes(result) === 1));

    /**
     * Fails the jobs whose lease expired. A job out of attempts is
     * dead-lettered with its outbox row, and its scheduled feed moves on.
     */
    const recoverStaleJobLeases = Effect.fn('jobs.recoverStaleJobLeases')(
        function* (now: number, limit: number) {
            const staleJobs = db
                .select({ id: other.id })
                .from(other)
                .where(
                    and(
                        eq(other.kind, FEED_REFRESH_JOB_KIND),
                        eq(other.state, literal('running')),
                        lte(other.leaseExpiresAt, now),
                    ),
                )
                .orderBy(other.leaseExpiresAt, other.id)
                .limit(boundedLimit(limit, MAX_DUE_FEEDS));
            const exhausted = sql`${j.attemptCount} >= ${j.maxAttempts}`;
            const staleLease = {
                lastErrorClass: 'stale_lease',
                lastErrorMessage: 'Worker lease expired',
            };
            const [, recovered] = yield* batch([
                db
                    .update(f)
                    .set({
                        nextRefreshAt: sql`MAX(${f.nextRefreshAt} + 1, ${now + DEFAULT_REFRESH_INTERVAL_MS})`,
                        updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                    })
                    .where(
                        inArray(
                            f.id,
                            db
                                .select({ feedId: payloadFeedId(j) })
                                .from(j)
                                .where(
                                    and(
                                        inArray(j.id, staleJobs),
                                        exhausted,
                                        isScheduled(j),
                                    ),
                                ),
                        ),
                    ),
                db
                    .update(j)
                    .set({
                        state: sql`CASE WHEN ${exhausted} THEN 'dead_lettered' ELSE 'failed' END`,
                        availableAt: now,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        completedAt: sql`CASE WHEN ${exhausted} THEN ${now} ELSE NULL END`,
                        ...staleLease,
                        updatedAt: now,
                    })
                    .where(inArray(j.id, staleJobs)),
                db
                    .update(o)
                    .set({
                        state: 'dead_lettered',
                        sentAt: null,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        ...staleLease,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(o.topic, FEED_REFRESH_TOPIC),
                            ne(o.state, literal('dead_lettered')),
                            inArray(
                                o.jobId,
                                db
                                    .select({ id: j.id })
                                    .from(j)
                                    .where(
                                        and(
                                            // The statement above sets
                                            // completed_at = now on the jobs
                                            // it dead-letters. The state list
                                            // of jobs_terminal_completed lets
                                            // SQLite use that index instead
                                            // of reading every job.
                                            isIn(j.state, TERMINAL_STATES),
                                            eq(j.completedAt, now),
                                            eq(j.kind, FEED_REFRESH_JOB_KIND),
                                            eq(
                                                j.state,
                                                literal('dead_lettered'),
                                            ),
                                            eq(j.lastErrorClass, 'stale_lease'),
                                            eq(j.updatedAt, now),
                                        ),
                                    ),
                            ),
                        ),
                    ),
            ]);
            return changes(recovered);
        },
    );

    /**
     * Finds jobs whose queue message was sent long ago but never consumed.
     * Each is sent again, or dead-lettered when out of attempts.
     */
    const reconcileStrandedRefreshJobs = Effect.fn(
        'jobs.reconcileStrandedRefreshJobs',
    )(function* (input: {
        readonly now: number;
        readonly staleBefore: number;
        readonly limit: number;
    }) {
        const { now, staleBefore } = input;
        const candidates = yield* query(
            db
                .select({
                    id: o.id,
                    exhausted: sql<number>`CASE WHEN ${o.attemptCount} >= ${MAX_OUTBOX_ATTEMPTS} OR ${j.attemptCount} >= ${j.maxAttempts} THEN 1 ELSE 0 END`,
                })
                .from(sql`${j} INDEXED BY jobs_feed_refresh_reconcile`)
                .innerJoin(o, eq(o.jobId, j.id))
                .where(
                    and(
                        eq(j.kind, KIND),
                        isIn(j.state, ['queued', 'failed']),
                        lte(j.updatedAt, staleBefore),
                        lte(j.availableAt, now),
                        eq(o.topic, FEED_REFRESH_TOPIC),
                        eq(o.state, literal('sent')),
                        lte(o.updatedAt, staleBefore),
                    ),
                )
                .orderBy(j.updatedAt, j.id)
                .limit(boundedLimit(input.limit, MAX_DUE_FEEDS)),
        );
        const exhaustedIds = candidates
            .filter((row) => row.exhausted === 1)
            .map((row) => row.id);
        const redriveIds = candidates
            .filter((row) => row.exhausted !== 1)
            .map((row) => row.id);

        const selected = sql`json_each(${JSON.stringify(exhaustedIds)}) selected`;
        const isSelected = sql`${leased.id} = CAST(selected.value AS INTEGER)`;
        const redriveExhausted = {
            lastErrorClass: 'queue_redrive_exhausted',
            lastErrorMessage: 'Queue redrive attempts exhausted',
        };
        const deadLetteredNow = (table: Jobs) =>
            and(
                eq(table.kind, FEED_REFRESH_JOB_KIND),
                eq(table.state, literal('dead_lettered')),
                eq(table.lastErrorClass, 'queue_redrive_exhausted'),
                eq(table.updatedAt, now),
            );
        const deadLetter = [
            db
                .update(j)
                .set({
                    state: 'dead_lettered',
                    completedAt: now,
                    ...redriveExhausted,
                    updatedAt: now,
                })
                .where(
                    and(
                        inArray(
                            j.id,
                            db
                                .select({ jobId: leased.jobId })
                                .from(leased)
                                .innerJoin(selected, isSelected)
                                .where(
                                    and(
                                        eq(leased.topic, FEED_REFRESH_TOPIC),
                                        eq(leased.state, literal('sent')),
                                        or(
                                            gte(
                                                leased.attemptCount,
                                                MAX_OUTBOX_ATTEMPTS,
                                            ),
                                            gte(j.attemptCount, j.maxAttempts),
                                        ),
                                    ),
                                ),
                        ),
                        eq(j.kind, FEED_REFRESH_JOB_KIND),
                        isIn(j.state, ['queued', 'failed']),
                        lte(j.updatedAt, staleBefore),
                        lte(j.availableAt, now),
                    ),
                ),
            db
                .update(f)
                .set({
                    nextRefreshAt: sql`MAX(${f.nextRefreshAt} + 1, ${now + DEFAULT_REFRESH_INTERVAL_MS})`,
                    updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                })
                .where(
                    inArray(
                        f.id,
                        db
                            .select({ feedId: payloadFeedId(lease) })
                            .from(lease)
                            .innerJoin(leased, eq(leased.jobId, lease.id))
                            .innerJoin(selected, isSelected)
                            .where(
                                and(
                                    eq(leased.topic, FEED_REFRESH_TOPIC),
                                    eq(leased.state, literal('sent')),
                                    deadLetteredNow(lease),
                                    isScheduled(lease),
                                ),
                            ),
                    ),
                ),
            db
                .update(o)
                .set({
                    state: 'dead_lettered',
                    sentAt: null,
                    ...redriveExhausted,
                    updatedAt: now,
                })
                .where(
                    and(
                        inIds(o.id, exhaustedIds),
                        eq(o.topic, FEED_REFRESH_TOPIC),
                        eq(o.state, literal('sent')),
                        exists(
                            db
                                .select({ one })
                                .from(lease)
                                .where(
                                    and(
                                        eq(lease.id, o.jobId),
                                        deadLetteredNow(lease),
                                    ),
                                ),
                        ),
                    ),
                ),
        ] as const;
        const redrive = db
            .update(o)
            .set({
                state: 'pending',
                attemptCount: sql`${o.attemptCount} + 1`,
                availableAt: now,
                sentAt: null,
                lastErrorClass: 'queue_delivery_lost',
                lastErrorMessage: 'Queue delivery was not observed',
                updatedAt: now,
            })
            .where(
                and(
                    inIds(o.id, redriveIds),
                    eq(o.topic, FEED_REFRESH_TOPIC),
                    eq(o.state, literal('sent')),
                    lt(o.attemptCount, MAX_OUTBOX_ATTEMPTS),
                    lte(o.updatedAt, staleBefore),
                    exists(
                        db
                            .select({ one })
                            .from(lease)
                            .where(
                                and(
                                    eq(lease.id, o.jobId),
                                    eq(lease.kind, FEED_REFRESH_JOB_KIND),
                                    isIn(lease.state, ['queued', 'failed']),
                                    lt(lease.attemptCount, lease.maxAttempts),
                                    lte(lease.updatedAt, staleBefore),
                                    lte(lease.availableAt, now),
                                ),
                            ),
                    ),
                ),
            );

        if (exhaustedIds.length === 0) {
            const redriven =
                redriveIds.length === 0 ? 0 : changes(yield* query(redrive));
            return { redriven, deadLettered: 0 };
        }
        const [deadJobs, , deadOutbox, redrove] = yield* batch(
            redriveIds.length === 0 ? deadLetter : [...deadLetter, redrive],
        );
        if (changes(deadOutbox) !== changes(deadJobs)) {
            return yield* new InvariantError({
                operation: 'jobs.reconcileStrandedRefreshJobs',
            });
        }
        return {
            redriven: redrove === undefined ? 0 : changes(redrove),
            deadLettered: changes(deadJobs),
        };
    });

    /** Deletes old refresh history, keeping each feed's latest refresh. */
    const cleanupRefreshHistory = (cutoff: number, limit: number) => {
        const old = alias(feedRefreshes, 'old');
        const newer = alias(feedRefreshes, 'newer');
        const hasNewer = exists(
            db
                .select({ one })
                .from(newer)
                .where(
                    and(
                        eq(newer.feedId, old.feedId),
                        or(
                            sql`${newer.refreshedAt} > ${old.refreshedAt}`,
                            and(
                                eq(newer.refreshedAt, old.refreshedAt),
                                sql`${newer.id} > ${old.id}`,
                            ),
                        ),
                    ),
                ),
        );
        return query(
            db.delete(fr).where(
                inArray(
                    fr.id,
                    db
                        .select({ id: old.id })
                        .from(old)
                        .where(and(lt(old.refreshedAt, cutoff), hasNewer))
                        .orderBy(old.refreshedAt, old.id)
                        .limit(boundedLimit(limit, MAX_HISTORY_CLEANUP)),
                ),
            ),
        ).pipe(Effect.map(changes));
    };

    /**
     * Deletes terminal jobs of every kind, with their outbox rows, unless a
     * dispatcher still holds the outbox lease.
     */
    const cleanupTerminalJobs = (cutoff: number, limit: number) =>
        query(
            db
                .delete(j)
                .where(
                    inArray(
                        j.id,
                        db
                            .select({ id: lease.id })
                            .from(lease)
                            .where(
                                and(
                                    isIn(lease.state, TERMINAL_STATES),
                                    lt(lease.completedAt, cutoff),
                                    notExists(
                                        db
                                            .select({ one })
                                            .from(leased)
                                            .where(
                                                and(
                                                    eq(leased.jobId, lease.id),
                                                    eq(
                                                        leased.state,
                                                        literal('leased'),
                                                    ),
                                                ),
                                            ),
                                    ),
                                ),
                            )
                            .orderBy(lease.completedAt, lease.id)
                            .limit(
                                boundedLimit(limit, MAX_TERMINAL_JOB_CLEANUP),
                            ),
                    ),
                )
                // D1's change count would include the outbox rows the
                // cascade deletes; RETURNING counts the jobs only.
                .returning({ id: j.id }),
        ).pipe(Effect.map((deleted) => deleted.length));

    /**
     * Stores a successful refresh in one batch. Every statement checks that
     * the claim still holds the lease and that no subscriber changed their
     * filter since the processor read it. If a check fails, a statement
     * changes fewer rows than expected and the commit reports a lost lease.
     */
    const commitRefresh = Effect.fn('jobs.commitRefresh')(function* (
        input: CommitRefreshInput,
    ) {
        const operation = 'jobs.commitRefresh';
        const { claim, completedAt: now } = input;
        const { feedId } = claim;
        const hint = input.publisherRefreshIntervalMs;
        if (
            hint != null &&
            (!Number.isSafeInteger(hint) ||
                hint < 1 ||
                hint > MAX_PUBLISHER_REFRESH_INTERVAL_MS)
        ) {
            return yield* new InvariantError({ operation });
        }

        const snapshot = JSON.stringify(input.subscriptionFilterRevisions);
        const snapshotRows = sql`json_each(${snapshot}) snapshot`;
        const snapshotUser = sql`CAST(json_extract(snapshot.value, '$.userId') AS INTEGER)`;
        const snapshotRevision = sql`CAST(json_extract(snapshot.value, '$.filterRevision') AS INTEGER)`;
        const currentFilter = and(
            eq(current.feedId, feedId),
            isNotNull(current.filterRulesJson),
        );
        const committable = and(
            holdsLease(lease, claim, now),
            // Every current filter is in the snapshot...
            notExists(
                db
                    .select({ one })
                    .from(current)
                    .where(
                        and(
                            currentFilter,
                            notExists(
                                db
                                    .select({ one })
                                    .from(snapshotRows)
                                    .where(
                                        and(
                                            eq(snapshotUser, current.userId),
                                            eq(
                                                snapshotRevision,
                                                current.filterRevision,
                                            ),
                                        ),
                                    ),
                            ),
                        ),
                    ),
            ),
            // ...and every snapshot filter is still current.
            notExists(
                db
                    .select({ one })
                    .from(snapshotRows)
                    .where(
                        notExists(
                            db
                                .select({ one })
                                .from(current)
                                .where(
                                    and(
                                        currentFilter,
                                        eq(current.userId, snapshotUser),
                                        eq(
                                            current.filterRevision,
                                            snapshotRevision,
                                        ),
                                    ),
                                ),
                        ),
                    ),
            ),
        );
        const canCommit = exists(
            db.select({ one }).from(lease).where(committable),
        );

        // The statements, each with the change counts that mean it ran
        // under the lease.
        const statements: BatchItem<'sqlite'>[] = [];
        const expected: ((changed: number) => boolean)[] = [];
        const add = (
            statement: BatchItem<'sqlite'>,
            check: (changed: number) => boolean,
        ) => {
            statements.push(statement);
            expected.push(check);
        };
        const exactlyOne = (changed: number) => changed === 1;
        const atMostOne = (changed: number) => changed <= 1;
        const anyCount = () => true;

        const latestEntryAt = input.entries.reduce<number | null>(
            (latest, entry) => Math.max(latest ?? 0, entry.publishedAt),
            null,
        );
        const sourceChanged = or(
            input.siteUrl === undefined
                ? undefined
                : sql`${f.siteUrl} IS NOT ${input.siteUrl}`,
            input.faviconUrl === undefined
                ? undefined
                : sql`${f.feedFaviconUrl} IS NOT ${input.faviconUrl}`,
        );
        add(
            db
                .update(f)
                .set({
                    name: input.feedName,
                    siteUrl: input.siteUrl,
                    // A new site or icon URL makes the favicon cron look
                    // again.
                    faviconUpdatedAt:
                        sourceChanged === undefined
                            ? undefined
                            : sql`CASE WHEN ${sourceChanged} THEN NULL ELSE ${f.faviconUpdatedAt} END`,
                    feedFaviconUrl: input.faviconUrl,
                    etag: input.etag,
                    lastModified: input.lastModified,
                    publisherRefreshIntervalMs: hint,
                    consecutiveFailures: 0,
                    consecutiveNotFoundFailures: 0,
                    isGone: false,
                    movedToUrl: null,
                    lastAttemptAt: now,
                    lastSuccessfulRefreshAt: now,
                    latestEntryAt:
                        latestEntryAt === null
                            ? undefined
                            : sql`CASE WHEN ${f.latestEntryAt} IS NULL THEN ${latestEntryAt} ELSE MAX(${f.latestEntryAt}, ${latestEntryAt}) END`,
                    lastErrorClass: null,
                    lastErrorMessage: null,
                    updatedAt: now,
                })
                .where(and(eq(f.id, feedId), canCommit)),
            exactlyOne,
        );

        const currentContent = alias(entryContents, 'current_content');
        for (const entry of input.entries) {
            const { content, updateMask: mask } = entry;
            const ofEntry = eq(currentContent.entryId, e.id);
            const contentDiffers =
                content.type === 'stored'
                    ? notExists(
                          db
                              .select({ one })
                              .from(currentContent)
                              .where(
                                  and(
                                      ofEntry,
                                      sql`${currentContent.contentHash} IS ${content.hash}`,
                                  ),
                              ),
                      )
                    : exists(
                          db
                              .select({ one })
                              .from(currentContent)
                              .where(ofEntry),
                      );
            add(
                db
                    .insert(e)
                    .select(
                        db
                            .select(
                                insertRow({
                                    id: entryIdSequence.nextId,
                                    feedId: value(feedId),
                                    deduplicationKey: value(
                                        entry.deduplicationKey,
                                    ),
                                    sourceId: value(entry.sourceId),
                                    title: value(entry.title),
                                    url: value(entry.url),
                                    author: value(entry.author),
                                    publishedAt: value(entry.publishedAt),
                                    sourceUpdatedAt: value(
                                        entry.sourceUpdatedAt,
                                    ),
                                    contentStatus: value(content.type),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                    searchIndexedAt: NULL,
                                }),
                            )
                            .from(entryIdSequence)
                            .where(
                                and(
                                    eq(entryIdSequence.singleton, 1),
                                    canCommit,
                                ),
                            ),
                    )
                    // The mask names the fields the feed provided; the
                    // others keep their stored value.
                    .onConflictDoUpdate({
                        target: [e.feedId, e.deduplicationKey],
                        set: {
                            sourceId: sql`COALESCE(${excluded('source_id')}, ${e.sourceId})`,
                            title: mask.title ? excluded('title') : undefined,
                            url: mask.url ? excluded('url') : undefined,
                            author: mask.author
                                ? excluded('author')
                                : undefined,
                            publishedAt: mask.publishedAt
                                ? excluded('published_at')
                                : undefined,
                            sourceUpdatedAt: mask.sourceUpdatedAt
                                ? excluded('source_updated_at')
                                : undefined,
                            contentStatus: mask.content
                                ? excluded('content_status')
                                : undefined,
                            updatedAt: excluded('updated_at'),
                        },
                        setWhere: or(
                            and(
                                isNotNull(excluded('source_id')),
                                differs('source_id', e.sourceId),
                            ),
                            mask.title ? differs('title', e.title) : undefined,
                            mask.url ? differs('url', e.url) : undefined,
                            mask.author
                                ? differs('author', e.author)
                                : undefined,
                            mask.publishedAt
                                ? differs('published_at', e.publishedAt)
                                : undefined,
                            mask.sourceUpdatedAt
                                ? differs(
                                      'source_updated_at',
                                      e.sourceUpdatedAt,
                                  )
                                : undefined,
                            mask.content
                                ? or(
                                      differs(
                                          'content_status',
                                          e.contentStatus,
                                      ),
                                      contentDiffers,
                                  )
                                : undefined,
                        ),
                    }),
                // D1 counts the rows triggers change too: a new entry also
                // advances the ID sequence and the feed's entry count.
                (changed) => changed <= 3,
            );

            const thisEntry = and(
                eq(e.feedId, feedId),
                eq(e.deduplicationKey, entry.deduplicationKey),
            );
            if (mask.content && content.type === 'stored') {
                const size = new TextEncoder().encode(content.html).byteLength;
                if (size > MAX_CONTENT_BYTES) {
                    return yield* new InvariantError({ operation });
                }
                add(
                    db
                        .insert(ec)
                        .select(
                            db
                                .select(
                                    insertRow({
                                        entryId: e.id,
                                        contentHtml: value(content.html),
                                        contentHash: value(content.hash),
                                        encodedSizeBytes: value(size),
                                        createdAt: value(now),
                                        updatedAt: value(now),
                                    }),
                                )
                                .from(e)
                                .where(and(thisEntry, canCommit)),
                        )
                        .onConflictDoUpdate({
                            target: ec.entryId,
                            set: {
                                contentHtml: excluded('content_html'),
                                contentHash: excluded('content_hash'),
                                encodedSizeBytes:
                                    excluded('encoded_size_bytes'),
                                updatedAt: excluded('updated_at'),
                            },
                            setWhere: or(
                                differs('content_html', ec.contentHtml),
                                differs('content_hash', ec.contentHash),
                                differs(
                                    'encoded_size_bytes',
                                    ec.encodedSizeBytes,
                                ),
                            ),
                        }),
                    atMostOne,
                );
            } else if (mask.content) {
                add(
                    db
                        .delete(ec)
                        .where(
                            and(
                                eq(
                                    ec.entryId,
                                    db
                                        .select({ id: e.id })
                                        .from(e)
                                        .where(thisEntry),
                                ),
                                canCommit,
                            ),
                        ),
                    atMostOne,
                );
            }
        }

        // Each refreshed entry with the users whose filter hides it. The
        // keys travel as hex and unhex() restores the blob, so each key is
        // one (feed_id, deduplication_key) index lookup; hex() on the column
        // would read the feed's whole history.
        const mappings = JSON.stringify(
            input.entries.map((entry) => ({
                deduplicationKey: hex(entry.deduplicationKey),
                filteredUserIds: entry.filteredUserIds,
            })),
        );
        const mappedEntries = sql`json_each(${mappings}) mapping CROSS JOIN ${e} ON ${e.feedId} = ${feedId} AND ${e.deduplicationKey} = unhex(json_extract(mapping.value, '$.deduplicationKey'))`;
        if (input.entries.length > 0) {
            // Repeats the snapshot users as a plain list, so the primary key
            // (user_id, entry_id) finds the rows. Without it, the feed_id and
            // entry_id filters match no index and every interaction is read.
            const ofSnapshotUsers = sql`${ei.userId} IN (SELECT CAST(json_extract(value, '$.userId') AS INTEGER) FROM json_each(${snapshot}))`;
            const ofRefreshedEntries = sql`${ei.entryId} IN (SELECT ${e.id} FROM ${mappedEntries})`;
            const filterUnchanged = sql`EXISTS (SELECT 1 FROM ${snapshotRows} JOIN ${fs} ON ${fs.userId} = ${ei.userId} AND ${fs.feedId} = ${ei.feedId} AND ${fs.filterRevision} = ${snapshotRevision} WHERE ${snapshotUser} = ${ei.userId})`;
            const unfiltered = and(
                eq(ei.feedId, feedId),
                isNotNull(ei.filteredAt),
                ofSnapshotUsers,
                ofRefreshedEntries,
                filterUnchanged,
                canCommit,
            );
            // Entries the filter no longer hides lose their mark; a row with
            // nothing else in it goes.
            add(
                db
                    .delete(ei)
                    .where(
                        and(
                            unfiltered,
                            isNull(ei.readOverride),
                            isNull(ei.starredAt),
                            isNull(ei.archivedAt),
                        ),
                    ),
                anyCount,
            );
            add(
                db
                    .update(ei)
                    .set({ filteredAt: null, updatedAt: now })
                    .where(unfiltered),
                anyCount,
            );
            const user = sql<number>`CAST(users.value AS INTEGER)`;
            add(
                db
                    .insert(ei)
                    .select(
                        db
                            .select(
                                insertRow({
                                    userId: user,
                                    feedId: value(feedId),
                                    // The FROM clause is SQL, so Drizzle
                                    // cannot see that it joins entries.
                                    entryId: qualified(sql<number>`${e.id}`),
                                    readOverride: NULL,
                                    readChangedAt: NULL,
                                    starredAt: NULL,
                                    archivedAt: NULL,
                                    filteredAt: value(now),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(
                                sql`${mappedEntries} JOIN json_each(mapping.value, '$.filteredUserIds') users JOIN ${snapshotRows} ON ${snapshotUser} = ${user} JOIN ${fs} ON ${fs.userId} = ${user} AND ${fs.feedId} = ${e.feedId} AND ${fs.filterRevision} = ${snapshotRevision}`,
                            )
                            .where(canCommit),
                    )
                    .onConflictDoUpdate({
                        target: [ei.userId, ei.entryId],
                        set: {
                            filteredAt: excluded('filtered_at'),
                            updatedAt: excluded('updated_at'),
                        },
                    }),
                anyCount,
            );
        }

        const refreshedEntries = (created: boolean) =>
            qualified(
                sql<number>`(SELECT COUNT(*) FROM ${mappedEntries} WHERE ${e.createdAt} ${created ? sql`=` : sql`IS NOT`} ${now} AND ${e.updatedAt} = ${now})`,
            );
        add(
            db.insert(fr).select(
                db
                    .select(
                        insertRow({
                            id: value(input.historyId),
                            feedId: value(feedId),
                            jobId: lease.id,
                            refreshedAt: value(now),
                            wasSuccessful: value(1),
                            wasNotModified: value(input.notModified ? 1 : 0),
                            httpStatus: value(input.httpStatus),
                            entriesSeen: value(input.entries.length),
                            entriesCreated: refreshedEntries(true),
                            entriesUpdated: refreshedEntries(false),
                            durationMs: value(input.durationMs),
                            errorClass: NULL,
                            errorMessage: NULL,
                            createdAt: value(now),
                        }),
                    )
                    .from(lease)
                    .where(committable),
            ),
            exactlyOne,
        );
        add(countDailyRefresh(input.historyId, true), exactlyOne);

        const createdEntries = exists(
            db
                .select({ one })
                .from(fr)
                .where(
                    and(
                        eq(fr.id, input.historyId),
                        eq(fr.feedId, feedId),
                        sql`${fr.entriesCreated} > 0`,
                    ),
                ),
        );
        const unchanged = f.consecutiveUnchangedRefreshes;
        const [first, second, third, fourth, last] =
            UNCHANGED_REFRESH_INTERVALS_MS;
        // New entries keep the default interval; each unchanged refresh in a
        // row waits longer. The publisher's interval is the minimum.
        const adaptiveInterval = sql`MAX(CASE WHEN ${createdEntries} THEN ${DEFAULT_REFRESH_INTERVAL_MS} WHEN ${unchanged} <= 0 THEN ${first} WHEN ${unchanged} = 1 THEN ${second} WHEN ${unchanged} = 2 THEN ${third} WHEN ${unchanged} = 3 THEN ${fourth} ELSE ${last} END, COALESCE(${f.publisherRefreshIntervalMs}, 0))`;
        add(
            db
                .update(f)
                .set({
                    consecutiveUnchangedRefreshes: sql`CASE WHEN ${createdEntries} THEN 0 ELSE MIN(${unchanged} + 1, 5) END`,
                    nextRefreshAt:
                        input.nextRefreshAt === null
                            ? sql`${now} + ${adaptiveInterval}`
                            : Math.max(now, input.nextRefreshAt),
                    updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                })
                .where(and(eq(f.id, feedId), canCommit)),
            exactlyOne,
        );
        add(
            db
                .update(j)
                .set({
                    state: 'succeeded',
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    completedAt: now,
                    updatedAt: now,
                })
                .where(
                    eq(
                        j.id,
                        db
                            .select({ id: lease.id })
                            .from(lease)
                            .where(committable),
                    ),
                ),
            exactlyOne,
        );

        const [head, ...rest] = statements;
        if (head === undefined) return yield* new InvariantError({ operation });
        const results = yield* batch([head, ...rest]);
        if (
            results.some(
                (result, index) => expected[index]?.(changes(result)) !== true,
            )
        ) {
            return yield* new RefreshLeaseLostError({
                operationId: claim.operationId,
            });
        }
    });

    /**
     * Ends the job of a failed refresh. The feed schedule retries the feed
     * later with a growing backoff instead of quick retries inside the job.
     */
    const recordRefreshFailure = Effect.fn('jobs.recordRefreshFailure')(
        function* (input: RecordRefreshFailureInput) {
            const { claim, failedAt: now } = input;
            const errors = errorFields(input.errorClass, input.errorMessage);
            const claimed = holdsLease(lease, claim, now);
            const failures = f.consecutiveFailures;
            const notFound = f.consecutiveNotFoundFailures;
            const backoff = FAILED_REFRESH_BACKOFF_MS.slice(0, -1).map(
                (delay, failuresSoFar) =>
                    sql`WHEN ${failures} = ${failuresSoFar} THEN ${delay}`,
            );
            const results = yield* batch([
                db
                    .update(f)
                    .set({
                        consecutiveFailures: sql`${failures} + 1`,
                        consecutiveNotFoundFailures: input.markGone
                            ? sql`${notFound} + 1`
                            : 0,
                        isGone: input.markGone
                            ? sql`${notFound} + 1 >= ${GONE_AFTER_NOT_FOUND_REFRESHES}`
                            : false,
                        movedToUrl: input.movedToUrl,
                        lastAttemptAt: now,
                        lastFailedRefreshAt: now,
                        nextRefreshAt: sql`MAX(${input.retryAfterAt ?? now}, ${now} + CASE ${sql.join(backoff, sql` `)} ELSE ${FAILED_REFRESH_BACKOFF_MS.at(-1)} END)`,
                        ...errors,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(f.id, claim.feedId),
                            exists(
                                db.select({ one }).from(lease).where(claimed),
                            ),
                        ),
                    ),
                db.insert(fr).select(
                    db
                        .select(
                            insertRow({
                                id: value(input.historyId),
                                feedId: value(claim.feedId),
                                jobId: lease.id,
                                refreshedAt: value(now),
                                wasSuccessful: value(0),
                                wasNotModified: value(0),
                                httpStatus: value(input.httpStatus),
                                entriesSeen: value(0),
                                entriesCreated: value(0),
                                entriesUpdated: value(0),
                                durationMs: value(input.durationMs),
                                errorClass: value(errors.lastErrorClass),
                                errorMessage: value(errors.lastErrorMessage),
                                createdAt: value(now),
                            }),
                        )
                        .from(lease)
                        .where(claimed),
                ),
                countDailyRefresh(input.historyId, false),
                db
                    .update(o)
                    .set({
                        state: 'dead_lettered',
                        sentAt: null,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        ...errors,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(o.jobId, claim.jobId),
                            eq(o.topic, FEED_REFRESH_TOPIC),
                            ne(o.state, literal('dead_lettered')),
                            exists(
                                db
                                    .select({ one })
                                    .from(lease)
                                    .where(and(eq(lease.id, o.jobId), claimed)),
                            ),
                        ),
                    ),
                db
                    .update(j)
                    .set({
                        state: 'dead_lettered',
                        availableAt: now,
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        completedAt: now,
                        ...errors,
                        updatedAt: now,
                    })
                    .where(holdsLease(j, claim, now)),
            ]);
            if (results.some((result) => changes(result) !== 1)) {
                return yield* new RefreshLeaseLostError({
                    operationId: claim.operationId,
                });
            }
        },
    );

    return {
        createRefreshJob,
        listDueFeeds,
        leaseOutbox,
        markDispatched,
        releaseOutbox,
        claimRefreshJob,
        loadFeedInput,
        releaseRefreshJobLease,
        recoverStaleJobLeases,
        reconcileStrandedRefreshJobs,
        cleanupRefreshHistory,
        cleanupTerminalJobs,
        commitRefresh,
        recordRefreshFailure,
    };
});

export class JobRepository extends Context.Service<JobRepository>()(
    'larafeed/JobRepository',
    { make },
) {
    static readonly layer = Layer.effect(JobRepository, make);
}

/**
 * The Promise API that favicons/job-repository.worker.test.ts still calls.
 * New code uses JobRepository.
 */
export const makeJobRepository = (d1: D1) => ({
    cleanupTerminalJobs: (cutoff: number, limit: number) =>
        Effect.runPromise(
            d1
                .run({
                    sql: `DELETE FROM jobs
                        WHERE id IN (
                            SELECT j.id FROM jobs j
                            WHERE j.state IN ('succeeded', 'dead_lettered', 'canceled')
                              AND j.completed_at < ?
                              AND NOT EXISTS (
                                SELECT 1 FROM outbox_messages o
                                WHERE o.job_id = j.id AND o.state = 'leased'
                              )
                            ORDER BY j.completed_at, j.id LIMIT ?
                        )
                        RETURNING id`,
                    bindings: [
                        cutoff,
                        boundedLimit(limit, MAX_TERMINAL_JOB_CLEANUP),
                    ],
                })
                .pipe(Effect.map((result) => result.results.length)),
        ),
});
