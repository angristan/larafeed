import {
    and,
    eq,
    exists,
    gte,
    inArray,
    isNull,
    lt,
    lte,
    ne,
    notExists,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import { feedSubscriptions, feeds, jobs, outboxMessages } from '../db/schema';
import { InvariantError } from '../errors';
import {
    FAVICON_MAX_OUTBOX_ATTEMPTS,
    FAVICON_MAX_TERMINAL_JOB_CLEANUP,
    FAVICON_REFRESH_JOB_KIND,
    FAVICON_REFRESH_TOPIC,
    type FaviconJobClaim,
    type LeasedFaviconOutboxMessage,
} from './job-types';

const f = feeds;
const fs = feedSubscriptions;
const j = jobs;
const o = alias(outboxMessages, 'o');
const active = alias(jobs, 'active');
const done = alias(jobs, 'done');
const one = sql`1`;

/**
 * Job and message states are inlined in the SQL text, as the partial
 * indexes spell them.
 */
const literal = (state: string) => sql.raw(`'${state}'`);
const states = (...values: string[]) =>
    sql.raw(`(${values.map((state) => `'${state}'`).join(', ')})`);
const ACTIVE = states('pending', 'queued', 'running', 'failed');
const RUNNABLE = states('pending', 'failed');
const STRANDED = states('queued', 'failed');
const DEAD = literal('dead_lettered');
const TERMINAL = states('succeeded', 'dead_lettered', 'canceled');

/** The expression of the jobs_favicon_refresh_active_feed index. */
const feedIdOf = (payload: SQLiteColumn) =>
    sql<number>`CAST(json_extract(${payload}, '$.feedId') AS INTEGER)`;
const faviconJob = (table: typeof j | typeof active) =>
    eq(table.kind, FAVICON_REFRESH_JOB_KIND);
const faviconMessage = (table: typeof outboxMessages | typeof o) =>
    eq(table.topic, FAVICON_REFRESH_TOPIC);

/** The feed's favicon was never refreshed, or not since `cutoff`. */
export const staleFavicon = (cutoff: number) =>
    or(isNull(f.faviconUpdatedAt), lt(f.faviconUpdatedAt, cutoff));

const errorClass = (value: string) =>
    (value.trim() || 'favicon_refresh_error').slice(0, 64);
const changes = (result: D1Result) => result.meta.changes;

const fail = (operation: string) =>
    Effect.fail(new InvariantError({ operation }));

const decodePayload = <A>(
    operation: string,
    json: string,
    read: (value: unknown) => A | undefined,
) =>
    Effect.try({
        try: () => read(JSON.parse(json)),
        catch: () => new InvariantError({ operation }),
    }).pipe(
        Effect.flatMap((decoded) =>
            decoded === undefined ? fail(operation) : Effect.succeed(decoded),
        ),
    );

/** The single `key` of a JSON object payload. */
const onlyKey = (value: unknown, key: string): unknown =>
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 1
        ? Reflect.get(value, key)
        : undefined;

const feedIdPayload = (value: unknown) => {
    const feedId = onlyKey(value, 'feedId');
    return typeof feedId === 'number' &&
        Number.isSafeInteger(feedId) &&
        feedId > 0
        ? feedId
        : undefined;
};

const operationIdPayload = (value: unknown) => {
    const operationId = onlyKey(value, 'operationId');
    return typeof operationId === 'string' &&
        operationId.length > 0 &&
        operationId.length <= 256
        ? operationId
        : undefined;
};

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    const subscribed = exists(
        db.select({ one }).from(fs).where(eq(fs.feedId, f.id)),
    );
    const noActiveJob = notExists(
        db
            .select({ one })
            .from(active)
            .where(
                and(
                    faviconJob(active),
                    inArray(active.state, ACTIVE),
                    eq(feedIdOf(active.payloadJson), f.id),
                ),
            ),
    );
    const jobOf = (operationId: string) =>
        and(eq(j.operationId, operationId), faviconJob(j));

    /**
     * Marks the job's feed as refreshed when the statement just before this
     * one in the batch dead-lettered the job, so Cron does not pick a poison
     * favicon again before the stale window ends.
     */
    const terminalizeFeed = (operationId: string, now: number) =>
        db
            .update(f)
            .set({
                faviconUpdatedAt: now,
                updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
            })
            .where(
                and(
                    sql`changes() = 1`,
                    eq(
                        f.id,
                        db
                            .select({ feedId: feedIdOf(j.payloadJson) })
                            .from(j)
                            .where(and(jobOf(operationId), eq(j.state, DEAD))),
                    ),
                ),
            );

    /** Fails a running job whose lease expired, dead-lettering it when spent. */
    const expireJobLease = (operationId: string, now: number) => {
        const exhausted = sql`${j.attemptCount} >= ${j.maxAttempts}`;
        return db
            .update(j)
            .set({
                state: sql`CASE WHEN ${exhausted} THEN 'dead_lettered' ELSE 'failed' END`,
                completedAt: sql`CASE WHEN ${exhausted} THEN ${now} ELSE NULL END`,
                availableAt: now,
                leaseOwner: null,
                leaseExpiresAt: null,
                lastErrorClass: 'stale_lease',
                lastErrorMessage: 'Favicon Worker lease expired',
                updatedAt: now,
            })
            .where(
                and(
                    jobOf(operationId),
                    eq(j.state, literal('running')),
                    lte(j.leaseExpiresAt, now),
                ),
            );
    };

    /** Dead-letters the outbox message of a job this batch dead-lettered. */
    const deadLetterMessage = (
        operationId: string,
        now: number,
        error: { readonly class: string; readonly message: string },
        jobFilter?: SQL,
    ) =>
        db
            .update(outboxMessages)
            .set({
                state: 'dead_lettered',
                sentAt: null,
                leaseOwner: null,
                leaseExpiresAt: null,
                lastErrorClass: error.class,
                lastErrorMessage: error.message,
                updatedAt: now,
            })
            .where(
                and(
                    faviconMessage(outboxMessages),
                    ne(outboxMessages.state, DEAD),
                    eq(
                        outboxMessages.jobId,
                        db
                            .select({ id: j.id })
                            .from(j)
                            .where(
                                and(
                                    jobOf(operationId),
                                    eq(j.state, DEAD),
                                    jobFilter,
                                    eq(j.updatedAt, now),
                                ),
                            ),
                    ),
                ),
            );

    /** The three statements that end a running job whose lease expired. */
    const recoverExpiredLease = (operationId: string, now: number) =>
        [
            expireJobLease(operationId, now),
            terminalizeFeed(operationId, now),
            deadLetterMessage(
                operationId,
                now,
                {
                    class: 'stale_lease',
                    message: 'Favicon Worker lease expired',
                },
                eq(j.lastErrorClass, literal('stale_lease')),
            ),
        ] as const;

    const atMostOne = (operation: string, ...results: D1Result[]) =>
        results.every((result) => changes(result) <= 1)
            ? Effect.void
            : fail(operation);

    const listStaleFeedIds = Effect.fn('faviconJobs.listStaleFeedIds')(
        function* (cutoff: number, limit: number) {
            const rows = yield* query(
                db
                    .select({ id: f.id })
                    .from(f)
                    .where(and(staleFavicon(cutoff), subscribed, noActiveJob))
                    .orderBy(sql`COALESCE(${f.faviconUpdatedAt}, 0)`, f.id)
                    .limit(limit),
            );
            return rows.map(({ id }) => id);
        },
    );

    /**
     * Creates the job and its outbox message for a subscribed feed with no
     * active favicon job. Unless `force`, the favicon must also be stale.
     * Returns whether it created them.
     */
    const createJob = Effect.fn('faviconJobs.createJob')(function* (input: {
        readonly jobId: number;
        readonly outboxId: number;
        readonly operationId: string;
        readonly feedId: number;
        readonly cutoff: number;
        readonly force: boolean;
        readonly maxAttempts: number;
        readonly now: number;
    }) {
        const operation = 'faviconJobs.createJob';
        const now = value(input.now);
        const [job, message] = yield* batch([
            db
                .insert(j)
                .select(
                    db
                        .select(
                            insertRow({
                                id: value(input.jobId),
                                operationId: value(input.operationId),
                                kind: value(FAVICON_REFRESH_JOB_KIND),
                                state: value('pending'),
                                payloadJson: value(
                                    JSON.stringify({ feedId: input.feedId }),
                                ),
                                attemptCount: value(0),
                                maxAttempts: value(input.maxAttempts),
                                availableAt: now,
                                leaseOwner: NULL,
                                leaseExpiresAt: NULL,
                                startedAt: NULL,
                                completedAt: NULL,
                                lastErrorClass: NULL,
                                lastErrorMessage: NULL,
                                createdAt: now,
                                updatedAt: now,
                            }),
                        )
                        .from(f)
                        .where(
                            and(
                                eq(f.id, input.feedId),
                                input.force
                                    ? undefined
                                    : staleFavicon(input.cutoff),
                                subscribed,
                                noActiveJob,
                            ),
                        ),
                )
                .onConflictDoNothing(),
            db
                .insert(outboxMessages)
                .select(
                    db
                        .select(
                            insertRow({
                                id: value(input.outboxId),
                                jobId: j.id,
                                topic: value(FAVICON_REFRESH_TOPIC),
                                payloadJson: value(
                                    JSON.stringify({
                                        operationId: input.operationId,
                                    }),
                                ),
                                state: value('pending'),
                                attemptCount: value(0),
                                availableAt: now,
                                leaseOwner: NULL,
                                leaseExpiresAt: NULL,
                                sentAt: NULL,
                                lastErrorClass: NULL,
                                lastErrorMessage: NULL,
                                createdAt: now,
                                updatedAt: now,
                            }),
                        )
                        .from(j)
                        .where(jobOf(input.operationId)),
                )
                .onConflictDoNothing({ target: outboxMessages.jobId }),
        ]);
        if (changes(job) > 1 || changes(job) !== changes(message))
            return yield* fail(operation);
        return changes(job) === 1;
    });

    /**
     * Leases up to `limit` pending messages of runnable jobs. It first
     * settles expired leases: a dispatcher can send a message and then fail
     * to record it, and the consumer can finish the job before the lease
     * expires. Reopening only covers pending or failed jobs, and terminal
     * job cleanup skips jobs with a leased message, so it closes expired
     * leases of finished jobs too: a succeeded job's message was delivered,
     * and other finished jobs end with a dead-lettered message.
     */
    const leaseOutbox = Effect.fn('faviconJobs.leaseOutbox')(function* (input: {
        readonly owner: string;
        readonly now: number;
        readonly leaseMs: number;
        readonly limit: number;
        readonly operationId?: string;
    }) {
        const { now, limit } = input;
        const scope =
            input.operationId === undefined
                ? undefined
                : eq(j.operationId, input.operationId);
        const messages = (
            jobStates: SQL,
            messageState: SQL | undefined,
            orderBy: SQLiteColumn,
        ) =>
            inArray(
                outboxMessages.id,
                db
                    .select({ id: o.id })
                    .from(o)
                    .innerJoin(j, eq(j.id, o.jobId))
                    .where(
                        and(
                            faviconMessage(o),
                            faviconJob(j),
                            scope,
                            jobStates,
                            messageState,
                        ),
                    )
                    .orderBy(orderBy, o.id)
                    .limit(limit),
            );
        const expired = (jobStates: SQL) =>
            messages(
                jobStates,
                and(eq(o.state, literal('leased')), lte(o.leaseExpiresAt, now)),
                o.leaseExpiresAt,
            );
        const unleased = {
            leaseOwner: null,
            leaseExpiresAt: null,
            updatedAt: now,
        };
        const [delivered, ended, reopened, leased] = yield* batch([
            db
                .update(outboxMessages)
                .set({ ...unleased, state: 'sent', sentAt: now })
                .where(expired(eq(j.state, literal('succeeded')))),
            db
                .update(outboxMessages)
                .set({
                    ...unleased,
                    state: 'dead_lettered',
                    lastErrorClass: 'stale_lease',
                    lastErrorMessage:
                        'Favicon outbox lease expired after the job ended',
                })
                .where(
                    expired(
                        inArray(j.state, states('dead_lettered', 'canceled')),
                    ),
                ),
            db
                .update(outboxMessages)
                .set({
                    ...unleased,
                    state: 'pending',
                    availableAt: sql`MIN(${outboxMessages.availableAt}, ${now})`,
                })
                .where(expired(inArray(j.state, RUNNABLE))),
            db
                .update(outboxMessages)
                .set({
                    state: 'leased',
                    leaseOwner: input.owner,
                    leaseExpiresAt: now + Math.max(1, input.leaseMs),
                    updatedAt: now,
                })
                .where(
                    messages(
                        inArray(j.state, RUNNABLE),
                        and(
                            eq(o.state, literal('pending')),
                            lte(o.availableAt, now),
                        ),
                        o.availableAt,
                    ),
                )
                .returning({
                    id: outboxMessages.id,
                    jobId: outboxMessages.jobId,
                    payloadJson: outboxMessages.payloadJson,
                    attemptCount: outboxMessages.attemptCount,
                    leaseOwner: outboxMessages.leaseOwner,
                    leaseExpiresAt: outboxMessages.leaseExpiresAt,
                }),
        ]);
        if ([delivered, ended, reopened].some((r) => changes(r) > limit))
            return yield* fail('faviconJobs.leaseOutbox');
        return yield* Effect.forEach(leased, (row) =>
            decodePayload(
                'faviconJobs.leaseOutbox',
                row.payloadJson,
                operationIdPayload,
            ).pipe(
                Effect.map(
                    (operationId): LeasedFaviconOutboxMessage => ({
                        id: row.id,
                        jobId: row.jobId,
                        operationId,
                        attemptCount: row.attemptCount,
                        leaseOwner: input.owner,
                        leaseExpiresAt: row.leaseExpiresAt ?? 0,
                    }),
                ),
            ),
        );
    });

    /** The message is still leased by its dispatcher. */
    const holdsMessage = (
        table: typeof outboxMessages | typeof o,
        message: LeasedFaviconOutboxMessage,
        now: number,
    ) =>
        and(
            eq(table.id, message.id),
            faviconMessage(table),
            eq(table.state, literal('leased')),
            eq(table.leaseOwner, message.leaseOwner),
            gte(table.leaseExpiresAt, now),
        );

    /** The message's job, still runnable. */
    const runnableJobOf = (message: LeasedFaviconOutboxMessage) =>
        and(
            eq(j.id, message.jobId),
            jobOf(message.operationId),
            inArray(j.state, RUNNABLE),
        );

    const markDispatched = Effect.fn('faviconJobs.markDispatched')(function* (
        message: LeasedFaviconOutboxMessage,
        now: number,
    ) {
        const [job, sent] = yield* batch([
            db
                .update(j)
                .set({ state: 'queued', updatedAt: now })
                .where(
                    and(
                        runnableJobOf(message),
                        exists(
                            db
                                .select({ one })
                                .from(o)
                                .where(
                                    and(
                                        holdsMessage(o, message, now),
                                        eq(o.jobId, j.id),
                                    ),
                                ),
                        ),
                    ),
                ),
            db
                .update(outboxMessages)
                .set({
                    state: 'sent',
                    sentAt: now,
                    leaseOwner: null,
                    leaseExpiresAt: null,
                    updatedAt: now,
                })
                .where(
                    and(
                        holdsMessage(outboxMessages, message, now),
                        eq(outboxMessages.jobId, message.jobId),
                    ),
                ),
        ]);
        if (changes(job) !== 1 || changes(sent) !== 1)
            yield* fail('faviconJobs.markDispatched');
    });

    /**
     * Returns a message whose send failed to the outbox, or dead-letters it
     * with its job once the send attempts are spent.
     */
    const releaseOutbox = Effect.fn('faviconJobs.releaseOutbox')(
        function* (input: {
            readonly message: LeasedFaviconOutboxMessage;
            readonly now: number;
            readonly availableAt: number;
            readonly errorClass: string;
        }) {
            const operation = 'faviconJobs.releaseOutbox';
            const { message, now } = input;
            const lastErrorClass = errorClass(input.errorClass);
            const attempts = outboxMessages.attemptCount;
            const [released, job, feed] = yield* batch([
                db
                    .update(outboxMessages)
                    .set({
                        state: sql`CASE WHEN ${attempts} + 1 >= ${FAVICON_MAX_OUTBOX_ATTEMPTS} THEN 'dead_lettered' ELSE 'pending' END`,
                        attemptCount: sql`${attempts} + 1`,
                        availableAt: Math.max(now, input.availableAt),
                        leaseOwner: null,
                        leaseExpiresAt: null,
                        lastErrorClass,
                        lastErrorMessage: 'Favicon Queue send failed',
                        updatedAt: now,
                    })
                    .where(
                        and(
                            holdsMessage(outboxMessages, message, now),
                            eq(outboxMessages.jobId, message.jobId),
                        ),
                    ),
                db
                    .update(j)
                    .set({
                        state: 'dead_lettered',
                        completedAt: now,
                        lastErrorClass,
                        lastErrorMessage:
                            'Favicon Queue send attempts exhausted',
                        updatedAt: now,
                    })
                    .where(
                        and(
                            runnableJobOf(message),
                            exists(
                                db
                                    .select({ one })
                                    .from(o)
                                    .where(
                                        and(
                                            eq(o.id, message.id),
                                            eq(o.jobId, j.id),
                                            eq(o.state, DEAD),
                                        ),
                                    ),
                            ),
                        ),
                    ),
                terminalizeFeed(message.operationId, now),
            ]);
            if (changes(released) !== 1) yield* fail(operation);
            yield* atMostOne(operation, job, feed);
        },
    );

    /**
     * Leases the job to `owner`. When it can't, reports why: the job is
     * missing, finished, running elsewhere, or not yet available.
     */
    const claimJob = Effect.fn('faviconJobs.claimJob')(function* (input: {
        readonly operationId: string;
        readonly owner: string;
        readonly now: number;
        readonly leaseMs: number;
    }) {
        const operation = 'faviconJobs.claimJob';
        const { operationId, now } = input;
        const leaseExpiresAt = now + Math.max(1, input.leaseMs);
        const [expired, feed, message, claimed] = yield* batch([
            ...recoverExpiredLease(operationId, now),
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
                        jobOf(operationId),
                        inArray(j.state, states('pending', 'queued', 'failed')),
                        lte(j.availableAt, now),
                        lt(j.attemptCount, j.maxAttempts),
                    ),
                )
                .returning({
                    jobId: j.id,
                    payloadJson: j.payloadJson,
                    attemptCount: j.attemptCount,
                    maxAttempts: j.maxAttempts,
                }),
        ]);
        yield* atMostOne(operation, expired, feed, message);
        const [row, ...others] = claimed;
        if (others.length > 0) return yield* fail(operation);
        if (row !== undefined) {
            const feedId = yield* decodePayload(
                operation,
                row.payloadJson,
                feedIdPayload,
            );
            const claim: FaviconJobClaim = {
                jobId: row.jobId,
                operationId,
                feedId,
                attemptCount: row.attemptCount,
                maxAttempts: row.maxAttempts,
                leaseOwner: input.owner,
                leaseExpiresAt,
            };
            return { type: 'claimed', claim } as const;
        }
        const [existing] = yield* query(
            db
                .select({
                    state: j.state,
                    availableAt: j.availableAt,
                    leaseExpiresAt: j.leaseExpiresAt,
                })
                .from(j)
                .where(jobOf(operationId)),
        );
        switch (existing?.state) {
            case undefined:
                return { type: 'missing' } as const;
            case 'succeeded':
            case 'canceled':
                return { type: 'completed', state: existing.state } as const;
            case 'dead_lettered':
                return { type: 'dead', state: existing.state } as const;
            case 'running':
                return {
                    type: 'busy',
                    retryAt: existing.leaseExpiresAt ?? now + 1_000,
                } as const;
            default:
                return {
                    type: 'unavailable',
                    retryAt: existing.availableAt,
                } as const;
        }
    });

    /** The claim's job, still running under its lease. */
    const holdsJob = (claim: FaviconJobClaim, now: number) =>
        and(
            eq(j.id, claim.jobId),
            jobOf(claim.operationId),
            eq(j.state, literal('running')),
            eq(j.leaseOwner, claim.leaseOwner),
            gte(j.leaseExpiresAt, now),
        );
    const unleased = { leaseOwner: null, leaseExpiresAt: null };

    const completeJob = Effect.fn('faviconJobs.completeJob')(function* (
        claim: FaviconJobClaim,
        now: number,
    ) {
        const result = yield* query(
            db
                .update(j)
                .set({
                    ...unleased,
                    state: 'succeeded',
                    completedAt: now,
                    lastErrorClass: null,
                    lastErrorMessage: null,
                    updatedAt: now,
                })
                .where(holdsJob(claim, now)),
        );
        if (changes(result) !== 1) yield* fail('faviconJobs.completeJob');
    });

    /**
     * Records a failed attempt. The job retries at `availableAt`, or is
     * dead-lettered with its message when it used its last attempt.
     */
    const recordFailure = Effect.fn('faviconJobs.recordFailure')(
        function* (input: {
            readonly claim: FaviconJobClaim;
            readonly now: number;
            readonly availableAt: number;
            readonly errorClass: string;
        }) {
            const operation = 'faviconJobs.recordFailure';
            const { claim, now } = input;
            const terminal = claim.attemptCount >= claim.maxAttempts;
            const lastErrorClass = errorClass(input.errorClass);
            const [job, feed, message] = yield* batch([
                db
                    .update(j)
                    .set({
                        ...unleased,
                        state: terminal ? 'dead_lettered' : 'failed',
                        completedAt: terminal ? now : null,
                        availableAt: Math.max(now, input.availableAt),
                        lastErrorClass,
                        lastErrorMessage: 'Favicon refresh failed',
                        updatedAt: now,
                    })
                    .where(holdsJob(claim, now)),
                terminalizeFeed(claim.operationId, now),
                // Matches no message unless the first statement dead-lettered
                // the job.
                deadLetterMessage(claim.operationId, now, {
                    class: lastErrorClass,
                    message: 'Favicon refresh attempts exhausted',
                }),
            ]);
            if (
                changes(job) !== 1 ||
                changes(feed) > 1 ||
                changes(message) !== (terminal ? 1 : 0)
            )
                return yield* fail(operation);
            return { terminal };
        },
    );

    /** Ends up to `limit` running jobs whose lease expired. */
    const recoverStaleJobs = Effect.fn('faviconJobs.recoverStaleJobs')(
        function* (now: number, limit: number) {
            const operation = 'faviconJobs.recoverStaleJobs';
            const expired = yield* query(
                db
                    .select({ operationId: j.operationId })
                    .from(j)
                    .where(
                        and(
                            faviconJob(j),
                            eq(j.state, literal('running')),
                            lte(j.leaseExpiresAt, now),
                        ),
                    )
                    .orderBy(j.leaseExpiresAt, j.id)
                    .limit(limit),
            );
            let recovered = 0;
            for (const { operationId } of expired) {
                const [job, feed, message] = yield* batch(
                    recoverExpiredLease(operationId, now),
                );
                yield* atMostOne(operation, job, feed, message);
                recovered += changes(job);
            }
            return recovered;
        },
    );

    /**
     * Finds messages marked sent whose job never started, as when the Queue
     * lost the delivery. Each one is sent again, or dead-lettered with its
     * job once the job or the message used its last attempt.
     */
    const reconcileStrandedJobs = Effect.fn(
        'faviconJobs.reconcileStrandedJobs',
    )(function* (input: {
        readonly now: number;
        readonly staleBefore: number;
        readonly limit: number;
    }) {
        const operation = 'faviconJobs.reconcileStrandedJobs';
        const { now, staleBefore } = input;
        const stranded = yield* query(
            db
                .select({
                    id: o.id,
                    exhausted: sql<number>`CASE WHEN ${o.attemptCount} >= ${FAVICON_MAX_OUTBOX_ATTEMPTS} OR ${j.attemptCount} >= ${j.maxAttempts} THEN 1 ELSE 0 END`,
                })
                .from(o)
                .innerJoin(j, eq(j.id, o.jobId))
                .where(
                    and(
                        faviconMessage(o),
                        eq(o.state, literal('sent')),
                        lte(o.updatedAt, staleBefore),
                        faviconJob(j),
                        inArray(j.state, STRANDED),
                        lte(j.updatedAt, staleBefore),
                        lte(j.availableAt, now),
                    ),
                )
                .orderBy(o.updatedAt, o.id)
                .limit(input.limit),
        );
        const sentMessage = (id: number, state = literal('sent')) =>
            and(
                eq(outboxMessages.id, id),
                faviconMessage(outboxMessages),
                eq(outboxMessages.state, state),
            );
        const jobOfMessage = (id: number, state: SQL) =>
            and(
                eq(
                    j.id,
                    db
                        .select({ jobId: outboxMessages.jobId })
                        .from(outboxMessages)
                        .where(sentMessage(id, state)),
                ),
                faviconJob(j),
                inArray(j.state, STRANDED),
            );

        let redriven = 0;
        let deadLettered = 0;
        for (const { id, exhausted } of stranded) {
            if (exhausted === 1) {
                const error = {
                    lastErrorClass: 'queue_redrive_exhausted',
                    lastErrorMessage: 'Favicon Queue redrive exhausted',
                    updatedAt: now,
                };
                const [job, feed, message] = yield* batch([
                    db
                        .update(j)
                        .set({
                            ...error,
                            state: 'dead_lettered',
                            completedAt: now,
                        })
                        .where(jobOfMessage(id, literal('sent'))),
                    db
                        .update(f)
                        .set({
                            faviconUpdatedAt: now,
                            updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                        })
                        .where(
                            eq(
                                f.id,
                                db
                                    .select({ feedId: feedIdOf(j.payloadJson) })
                                    .from(j)
                                    .innerJoin(o, eq(o.jobId, j.id))
                                    .where(
                                        and(
                                            eq(o.id, id),
                                            faviconMessage(o),
                                            faviconJob(j),
                                            eq(j.state, DEAD),
                                        ),
                                    ),
                            ),
                        ),
                    db
                        .update(outboxMessages)
                        .set({ ...error, state: 'dead_lettered', sentAt: null })
                        .where(sentMessage(id)),
                ]);
                if (
                    changes(job) !== 1 ||
                    changes(feed) > 1 ||
                    changes(message) !== 1
                )
                    return yield* fail(operation);
                deadLettered += 1;
                continue;
            }
            const [message, job] = yield* batch([
                db
                    .update(outboxMessages)
                    .set({
                        state: 'pending',
                        sentAt: null,
                        attemptCount: sql`${outboxMessages.attemptCount} + 1`,
                        availableAt: now,
                        lastErrorClass: 'queue_delivery_lost',
                        lastErrorMessage:
                            'Favicon Queue delivery was not observed',
                        updatedAt: now,
                    })
                    .where(sentMessage(id)),
                db
                    .update(j)
                    .set({ state: 'pending', availableAt: now, updatedAt: now })
                    .where(jobOfMessage(id, literal('pending'))),
            ]);
            if (changes(message) !== 1 || changes(job) !== 1)
                return yield* fail(operation);
            redriven += 1;
        }
        return { redriven, deadLettered };
    });

    /**
     * Deletes jobs that ended before `cutoff`, with their outbox messages,
     * unless a dispatcher still leases one of the messages.
     */
    const cleanupTerminalJobs = (cutoff: number, limit: number) =>
        query(
            db
                .delete(j)
                .where(
                    inArray(
                        j.id,
                        db
                            .select({ id: done.id })
                            .from(done)
                            .where(
                                and(
                                    sql`${done.state} IN ${TERMINAL}`,
                                    lt(done.completedAt, cutoff),
                                    notExists(
                                        db
                                            .select({ one })
                                            .from(o)
                                            .where(
                                                and(
                                                    eq(o.jobId, done.id),
                                                    eq(
                                                        o.state,
                                                        literal('leased'),
                                                    ),
                                                ),
                                            ),
                                    ),
                                ),
                            )
                            .orderBy(done.completedAt, done.id)
                            .limit(
                                Math.max(
                                    1,
                                    Math.min(
                                        FAVICON_MAX_TERMINAL_JOB_CLEANUP,
                                        Math.trunc(limit),
                                    ),
                                ),
                            ),
                    ),
                )
                // D1's change count would include the outbox rows the
                // cascade deletes; RETURNING counts the jobs only.
                .returning({ id: j.id }),
        ).pipe(Effect.map((deleted) => deleted.length));

    return {
        listStaleFeedIds,
        cleanupTerminalJobs,
        createJob,
        leaseOutbox,
        markDispatched,
        releaseOutbox,
        claimJob,
        completeJob,
        recordFailure,
        recoverStaleJobs,
        reconcileStrandedJobs,
    };
});

/** The favicon refresh jobs and their outbox messages in D1. */
export class FaviconJobs extends Context.Service<FaviconJobs>()(
    'larafeed/FaviconJobs',
    { make },
) {
    static readonly layer = Layer.effect(FaviconJobs, make);
}
