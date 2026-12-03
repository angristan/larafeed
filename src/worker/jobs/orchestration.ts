import { Cause, Clock, Context, Effect, Layer, Result } from 'effect';

import { generateRandomToken, generateSafeId } from '../auth/crypto';
import {
    recordHandledFailure,
    safeErrorClass,
    spanNames,
} from '../observability';
import {
    ManualRefreshCooldownError,
    RefreshAlreadyActiveError,
} from './errors';
import { JobRepository } from './repository';
import {
    DEFAULT_JOB_LEASE_MS,
    DEFAULT_MAX_ATTEMPTS,
    DEFAULT_OUTBOX_LEASE_MS,
    DEFAULT_REFRESH_REDRIVE_AGE_MS,
    FEED_REFRESH_RETENTION_MS,
    MANUAL_REFRESH_COOLDOWN_MS,
    MAX_BACKOFF_MS,
    MAX_DUE_FEEDS,
    MAX_FAILED_REFRESH_BACKOFF_MS,
    MAX_HISTORY_CLEANUP,
    MAX_OUTBOX_MESSAGES,
    MAX_TERMINAL_JOB_CLEANUP,
    type QueueDecision,
    type RefreshJobClaim,
    type RefreshProcessor,
    type RefreshProcessorResult,
    type RefreshQueueMessage,
    type RefreshTrigger,
    TERMINAL_JOB_RETENTION_MS,
} from './types';

export interface JobOrchestratorOptions {
    readonly send: (
        message: RefreshQueueMessage,
    ) => Effect.Effect<void, unknown>;
    readonly processor: RefreshProcessor;
    readonly scheduleFavicon?: (
        feedId: number,
    ) => Effect.Effect<unknown, unknown>;
    readonly generateId?: () => Effect.Effect<number, unknown>;
    readonly generateToken?: () => Effect.Effect<string, unknown>;
    readonly jobLeaseMs?: number;
    readonly outboxLeaseMs?: number;
    readonly maxAttempts?: number;
}

export interface CronOptions {
    readonly reserve?: boolean;
    readonly dispatch?: boolean;
    readonly dueLimit?: number;
    readonly dispatchLimit?: number;
    readonly staleLeaseLimit?: number;
    readonly redriveLimit?: number;
    readonly cleanupLimit?: number;
    readonly jobCleanupLimit?: number;
}

const limit = (value: number | undefined, maximum: number): number =>
    Math.max(1, Math.min(maximum, Math.trunc(value ?? maximum)));

export const retryBackoffMs = (attempt: number): number => {
    const exponent = Math.max(0, Math.min(20, Math.trunc(attempt) - 1));
    return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** exponent);
};

const retryDecision = (
    reason: string,
    now: number,
    retryAt: number,
): QueueDecision => ({
    action: 'retry',
    reason,
    retryDelaySeconds: Math.max(1, Math.ceil((retryAt - now) / 1_000)),
});

export const decodeRefreshQueueMessage = (
    body: unknown,
): RefreshQueueMessage | null => {
    if (
        typeof body !== 'object' ||
        body === null ||
        !('operationId' in body) ||
        typeof body.operationId !== 'string' ||
        body.operationId.length === 0 ||
        body.operationId.length > 256 ||
        Object.keys(body).length !== 1
    ) {
        return null;
    }
    return { operationId: body.operationId };
};

const errorDetails = (
    cause: unknown,
    fallbackClass: string,
    fallback: string,
) =>
    cause instanceof Error
        ? {
              errorClass: cause.name || fallbackClass,
              errorMessage: cause.message,
          }
        : { errorClass: fallbackClass, errorMessage: fallback };

/** Recovers from failures and defects, but lets interruption through. */
const catchAll =
    <B, E2, R2>(
        handler: (cause: Cause.Cause<unknown>) => Effect.Effect<B, E2, R2>,
    ) =>
    <A, E, R>(
        effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A | B, E | E2, R | R2> =>
        Effect.catchCause(
            effect,
            (cause): Effect.Effect<B, E | E2, R2> =>
                Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : handler(cause),
        );

const refreshFailure = (
    stage: string,
    attributes: Record<string, number | undefined>,
    cause: unknown,
) =>
    Effect.sync(() =>
        recordHandledFailure(
            spanNames.jobFailure,
            { 'app.subsystem': 'refresh', ...attributes },
            { errorClass: safeErrorClass(cause), stage, retryable: true },
        ),
    );

export const makeJobOrchestrator = Effect.fnUntraced(function* (
    options: JobOrchestratorOptions,
) {
    const repository = yield* JobRepository;
    const {
        generateId = generateSafeId,
        generateToken = generateRandomToken,
        jobLeaseMs = DEFAULT_JOB_LEASE_MS,
        outboxLeaseMs = DEFAULT_OUTBOX_LEASE_MS,
        maxAttempts = DEFAULT_MAX_ATTEMPTS,
    } = options;

    const createJob = Effect.fnUntraced(function* (
        feedId: number,
        operationId: string,
        trigger: RefreshTrigger,
        now: number,
        manualCooldownMs = 0,
    ) {
        const [jobId, outboxId] = yield* Effect.all([
            generateId(),
            generateId(),
        ]);
        return yield* repository.createRefreshJob({
            jobId,
            outboxId,
            operationId,
            feedId,
            trigger,
            maxAttempts,
            now,
            manualCooldownMs,
        });
    });

    /**
     * Creates a manual refresh job unless the feed refreshed in the last
     * five minutes or another refresh is active. A repeated operation ID
     * returns the job it created first.
     */
    const requestManualRefresh = Effect.fn('jobs.requestManualRefresh')(
        function* (feedId: number, operationId?: string) {
            const id =
                operationId ?? `feed-refresh:manual:${yield* generateToken()}`;
            const result = yield* createJob(
                feedId,
                id,
                'manual',
                yield* Clock.currentTimeMillis,
                MANUAL_REFRESH_COOLDOWN_MS,
            );
            if (result.type === 'cooldown') {
                return yield* new ManualRefreshCooldownError({
                    feedId,
                    retryAt: result.retryAt,
                });
            }
            if (result.type === 'active') {
                return yield* new RefreshAlreadyActiveError({ feedId });
            }
            return {
                operationId: result.job.operationId,
                created: result.type === 'created',
                job: result.job,
            };
        },
    );

    /** Creates a scheduled job for each due feed, one operation per slot. */
    const reserveDueRefreshes = Effect.fn('jobs.reserveDueRefreshes')(
        function* (requestedLimit: number = MAX_DUE_FEEDS) {
            const now = yield* Clock.currentTimeMillis;
            const feeds = yield* repository.listDueFeeds(
                now,
                limit(requestedLimit, MAX_DUE_FEEDS),
            );
            let reserved = 0;
            const operations: string[] = [];
            for (const feed of feeds) {
                const result = yield* createJob(
                    feed.id,
                    `feed-refresh:scheduled:${feed.id}:${feed.nextRefreshAt}`,
                    'scheduled',
                    now,
                );
                if (result.type === 'cooldown') continue;
                if (result.type === 'created') reserved += 1;
                operations.push(result.job.operationId);
            }
            return { reserved, operations };
        },
    );

    /**
     * Sends leased outbox messages to the queue. A failed send releases the
     * message with a backoff. A send whose D1 update fails stays leased:
     * the lease expires and the message is sent again with the same
     * operation ID, which the consumer handles idempotently.
     */
    const dispatchOutbox = Effect.fn('jobs.dispatchOutbox')(function* (
        requestedLimit: number = MAX_OUTBOX_MESSAGES,
        operationId?: string,
    ) {
        const now = yield* Clock.currentTimeMillis;
        const leased = yield* repository.leaseOutbox({
            owner: `outbox:${yield* generateToken()}`,
            now,
            leaseMs: outboxLeaseMs,
            limit: limit(requestedLimit, MAX_OUTBOX_MESSAGES),
            ...(operationId === undefined ? {} : { operationId }),
        });
        let sent = 0;
        let released = 0;
        let ambiguous = 0;
        for (const message of leased) {
            const sendResult = yield* Effect.result(
                options.send({ operationId: message.operationId }),
            );
            if (Result.isFailure(sendResult)) {
                const cause = sendResult.failure;
                recordHandledFailure(
                    spanNames.dispatchFailure,
                    {
                        'app.subsystem': 'refresh',
                        'app.failure.stage': 'queue_send',
                        'app.job.attempt': message.attemptCount + 1,
                    },
                    {
                        errorClass: safeErrorClass(cause),
                        stage: 'queue_send',
                        retryable: true,
                    },
                );
                yield* repository.releaseOutbox({
                    message,
                    now,
                    availableAt: now + retryBackoffMs(message.attemptCount + 1),
                    ...errorDetails(
                        cause,
                        'queue_send_error',
                        'Queue send failed',
                    ),
                });
                released += 1;
                continue;
            }
            const marked = yield* repository.markDispatched(message, now).pipe(
                Effect.as(true),
                catchAll((cause) =>
                    Effect.sync(() => {
                        recordHandledFailure(
                            spanNames.dispatchFailure,
                            {
                                'app.subsystem': 'refresh',
                                'app.failure.stage': 'outbox_mark_dispatched',
                            },
                            {
                                errorClass: safeErrorClass(Cause.squash(cause)),
                                stage: 'outbox_mark_dispatched',
                                retryable: true,
                            },
                        );
                        return false;
                    }),
                ),
            );
            if (marked) sent += 1;
            else ambiguous += 1;
        }
        return { leased: leased.length, sent, released, ambiguous };
    });

    /** Fetches the feed and stores the outcome under the job's lease. */
    const refresh = Effect.fnUntraced(function* (
        claim: RefreshJobClaim,
        now: number,
    ) {
        const feed = yield* repository.loadFeedInput(claim, now);
        const result = yield* options.processor(feed).pipe(
            Effect.catchDefect((cause) =>
                Effect.succeed<RefreshProcessorResult>({
                    type: 'failure',
                    retryable: true,
                    ...errorDetails(
                        cause,
                        'processor_error',
                        'Feed refresh processor failed',
                    ),
                }),
            ),
        );
        const completedAt = yield* Clock.currentTimeMillis;
        const historyId = yield* generateId();
        if (result.type === 'failure') {
            recordHandledFailure(
                spanNames.jobFailure,
                {
                    'app.subsystem': 'refresh',
                    'app.feed.id': claim.feedId,
                    'app.job.attempt': claim.attemptCount,
                    'app.job.max_attempts': claim.maxAttempts,
                },
                {
                    errorClass: result.errorClass,
                    stage: 'processor',
                    retryable: result.retryable,
                    ...(result.httpStatus === undefined
                        ? {}
                        : { httpStatus: result.httpStatus }),
                    ...(result.retryAfterMs === undefined
                        ? {}
                        : { retryAfterMs: result.retryAfterMs }),
                },
            );
            yield* repository.recordRefreshFailure({
                claim,
                historyId,
                failedAt: completedAt,
                markGone: result.markGone,
                ...(result.movedToUrl === undefined
                    ? {}
                    : { movedToUrl: result.movedToUrl }),
                errorClass: result.errorClass,
                errorMessage: result.errorMessage,
                httpStatus: result.httpStatus ?? null,
                durationMs: result.durationMs ?? null,
                retryAfterAt:
                    result.retryAfterMs === undefined
                        ? null
                        : completedAt +
                          Math.min(
                              MAX_FAILED_REFRESH_BACKOFF_MS,
                              result.retryAfterMs,
                          ),
            });
            // The feed schedule retries the feed later.
            return { action: 'dead', reason: 'terminal_failure' } as const;
        }

        yield* repository.commitRefresh({
            claim,
            subscriptionFilterRevisions: feed.subscriptionFilters.map(
                ({ userId, filterRevision }) => ({ userId, filterRevision }),
            ),
            historyId,
            completedAt,
            etag: result.etag,
            lastModified: result.lastModified,
            nextRefreshAt: result.nextRefreshAt ?? null,
            publisherRefreshIntervalMs: result.publisherRefreshIntervalMs,
            httpStatus: result.httpStatus,
            durationMs: result.durationMs ?? null,
            notModified: result.type === 'not_modified',
            ...(result.type === 'success'
                ? {
                      feedName: result.feedName,
                      siteUrl: result.siteUrl,
                      faviconUrl: result.faviconUrl,
                  }
                : {}),
            entries: result.type === 'success' ? result.entries : [],
        });
        if (options.scheduleFavicon !== undefined) {
            // The commit stands. The favicon outbox or the favicon cron
            // finds the feed again if scheduling fails.
            yield* options
                .scheduleFavicon(claim.feedId)
                .pipe(
                    catchAll((cause) =>
                        refreshFailure(
                            'schedule_favicon',
                            { 'app.feed.id': claim.feedId },
                            Cause.squash(cause),
                        ),
                    ),
                );
        }
        return {
            action: 'ack',
            reason:
                result.type === 'not_modified' ? 'not_modified' : 'succeeded',
        } as const;
    });

    /**
     * Claims the job a queue message names and runs it. Every failure
     * becomes a queue decision: the message is never left unanswered.
     */
    const processQueueMessage = Effect.fn('jobs.processQueueMessage')(
        function* (body: unknown, requestedOwner?: string) {
            const message = decodeRefreshQueueMessage(body);
            if (message === null) {
                return { action: 'dead', reason: 'invalid_message' } as const;
            }
            const now = yield* Clock.currentTimeMillis;
            let activeClaim: RefreshJobClaim | undefined;
            const run = Effect.gen(function* () {
                const claimed = yield* repository.claimRefreshJob({
                    operationId: message.operationId,
                    owner:
                        requestedOwner ?? `refresh:${yield* generateToken()}`,
                    now,
                    leaseMs: jobLeaseMs,
                });
                switch (claimed.type) {
                    case 'completed':
                        return {
                            action: 'ack',
                            reason: claimed.state,
                        } as const;
                    case 'dead':
                        return {
                            action: 'dead',
                            reason: claimed.state,
                        } as const;
                    case 'missing':
                        return {
                            action: 'dead',
                            reason: 'missing_job',
                        } as const;
                    case 'busy':
                        return retryDecision('job_busy', now, claimed.retryAt);
                    case 'unavailable':
                        return retryDecision(
                            'job_unavailable',
                            now,
                            claimed.retryAt,
                        );
                }
                activeClaim = claimed.claim;
                return yield* refresh(claimed.claim, now);
            });
            return yield* run.pipe(
                catchAll(
                    Effect.fnUntraced(function* (cause) {
                        const claim = activeClaim;
                        yield* refreshFailure(
                            'orchestration',
                            {
                                'app.feed.id': claim?.feedId,
                                'app.job.attempt': claim?.attemptCount,
                            },
                            Cause.squash(cause),
                        );
                        const failedAt = yield* Clock.currentTimeMillis;
                        const retryAt = failedAt + 30_000;
                        if (claim !== undefined) {
                            // Lease expiry recovers the job if D1 fails here.
                            yield* repository
                                .releaseRefreshJobLease({
                                    claim,
                                    now: failedAt,
                                    availableAt: retryAt,
                                    errorClass: 'orchestration_error',
                                    errorMessage:
                                        'Refresh orchestration failed',
                                })
                                .pipe(
                                    catchAll((releaseCause) =>
                                        refreshFailure(
                                            'lease_release',
                                            { 'app.feed.id': claim.feedId },
                                            Cause.squash(releaseCause),
                                        ),
                                    ),
                                );
                        }
                        return retryDecision(
                            'orchestration_error',
                            failedAt,
                            retryAt,
                        );
                    }),
                ),
            );
        },
    );

    /**
     * The refresh cron: recovers expired leases, redrives lost queue
     * messages, deletes old history, then reserves and dispatches due
     * refreshes. Each step runs after the previous one; D1 serializes
     * writes anyway.
     */
    const runCron = Effect.fn('jobs.runCron')(function* (
        input: CronOptions = {},
    ) {
        const now = yield* Clock.currentTimeMillis;
        const recoveredJobs = yield* repository.recoverStaleJobLeases(
            now,
            limit(input.staleLeaseLimit, MAX_DUE_FEEDS),
        );
        const reconciled = yield* repository.reconcileStrandedRefreshJobs({
            now,
            staleBefore: Math.max(0, now - DEFAULT_REFRESH_REDRIVE_AGE_MS),
            limit: limit(input.redriveLimit, MAX_DUE_FEEDS),
        });
        const refreshHistoryDeleted = yield* repository.cleanupRefreshHistory(
            Math.max(0, now - FEED_REFRESH_RETENTION_MS),
            limit(input.cleanupLimit, MAX_HISTORY_CLEANUP),
        );
        const terminalJobsDeleted = yield* repository.cleanupTerminalJobs(
            Math.max(0, now - TERMINAL_JOB_RETENTION_MS),
            limit(input.jobCleanupLimit, MAX_TERMINAL_JOB_CLEANUP),
        );
        const reserved =
            input.reserve === false
                ? { reserved: 0 }
                : yield* reserveDueRefreshes(input.dueLimit);
        const dispatched =
            input.dispatch === false
                ? { leased: 0, sent: 0, released: 0, ambiguous: 0 }
                : yield* dispatchOutbox(input.dispatchLimit);
        return {
            recoveredJobs,
            redrivenJobs: reconciled.redriven,
            deadLetteredJobs: reconciled.deadLettered,
            reservedJobs: reserved.reserved,
            dispatched,
            refreshHistoryDeleted,
            terminalJobsDeleted,
        };
    });

    return {
        requestManualRefresh,
        reserveDueRefreshes,
        dispatchOutbox,
        processQueueMessage,
        runCron,
    };
});

export class JobOrchestrator extends Context.Service<JobOrchestrator>()(
    'larafeed/JobOrchestrator',
    { make: makeJobOrchestrator },
) {
    static readonly layer = (options: JobOrchestratorOptions) =>
        Layer.effect(JobOrchestrator, makeJobOrchestrator(options));
}
