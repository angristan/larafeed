import { Cause, Clock, Context, Effect, Layer } from 'effect';

import { generateRandomToken, generateSafeId } from '../auth/crypto';
import {
    recordHandledFailure,
    safeErrorClass,
    spanNames,
} from '../observability';
import { FaviconAssetCandidateError } from './assets';
import { FaviconJobs } from './job-repository';
import {
    FAVICON_JOB_LEASE_MS,
    FAVICON_MAX_BACKOFF_MS,
    FAVICON_MAX_DISPATCH,
    FAVICON_OUTBOX_LEASE_MS,
    FAVICON_QUEUE_MAX_ATTEMPTS,
    FAVICON_REDRIVE_AGE_MS,
    FAVICON_TERMINAL_JOB_RETENTION_MS,
    type FaviconJobClaim,
    type FaviconQueueDecision,
    type FaviconQueueMessage,
    type LeasedFaviconOutboxMessage,
} from './job-types';
import { FAVICON_STALE_AFTER_MS, FaviconConflict, Favicons } from './service';

/** Sends favicon refresh messages to the Queue. */
export class FaviconQueue extends Context.Service<
    FaviconQueue,
    {
        /** Fails with what the binding threw: its class is recorded. */
        readonly send: (
            message: FaviconQueueMessage,
        ) => Effect.Effect<void, unknown>;
    }
>()('larafeed/FaviconQueue') {
    static readonly layer = (queue: Queue<FaviconQueueMessage>) =>
        Layer.succeed(FaviconQueue, {
            send: (message) =>
                Effect.tryPromise({
                    try: () => queue.send(message, { contentType: 'json' }),
                    catch: (cause) => cause,
                }),
        });
}

const limit = (value: number | undefined, maximum: number): number =>
    Math.max(1, Math.min(maximum, Math.trunc(value ?? maximum)));

export const faviconRetryBackoffMs = (attempt: number): number => {
    const exponent = Math.max(0, Math.min(20, Math.trunc(attempt) - 1));
    return Math.min(FAVICON_MAX_BACKOFF_MS, 30_000 * 2 ** exponent);
};

export const decodeFaviconQueueMessage = (
    body: unknown,
): FaviconQueueMessage | null => {
    if (
        typeof body !== 'object' ||
        body === null ||
        !('operationId' in body) ||
        typeof body.operationId !== 'string' ||
        body.operationId.length === 0 ||
        body.operationId.length > 256 ||
        Object.keys(body).length !== 1
    )
        return null;
    return { operationId: body.operationId };
};

const retryDecision = (
    reason: string,
    now: number,
    retryAt: number,
): FaviconQueueDecision => ({
    action: 'retry',
    reason,
    retryDelaySeconds: Math.max(1, Math.ceil((retryAt - now) / 1_000)),
});

const failureClass = (cause: unknown): string => {
    if (cause instanceof FaviconAssetCandidateError)
        return `${cause._tag}.${cause.stage}`;
    if (
        typeof cause === 'object' &&
        cause !== null &&
        '_tag' in cause &&
        typeof cause._tag === 'string'
    )
        return cause._tag;
    if (cause instanceof Error && cause.name) return cause.name;
    return 'favicon_refresh_error';
};

/** Recovers from any failure or defect of `effect` with `onError`. */
const orElse = <A, B, E, R>(
    effect: Effect.Effect<A, unknown, R>,
    onError: (error: unknown) => Effect.Effect<B, E, R>,
) => Effect.catchCause(effect, (cause) => onError(Cause.squash(cause)));

const reportFailure = (
    span: typeof spanNames.jobFailure | typeof spanNames.dispatchFailure,
    stage: string,
    error: unknown,
    attributes: Record<string, string | number> = {},
    errorClass = safeErrorClass(error),
) =>
    Effect.sync(() =>
        recordHandledFailure(
            span,
            {
                'app.subsystem': 'favicon',
                'app.failure.stage': stage,
                ...attributes,
            },
            { errorClass, stage, retryable: true },
        ),
    );

const make = Effect.gen(function* () {
    const jobs = yield* FaviconJobs;
    const queue = yield* FaviconQueue;
    const favicons = yield* Favicons;
    const token = generateRandomToken();

    const createJob = Effect.fn('faviconOrchestrator.createJob')(function* (
        feedId: number,
        now: number,
        force = false,
    ) {
        const [jobId, outboxId, operationToken] = yield* Effect.all([
            generateSafeId(),
            generateSafeId(),
            token,
        ]);
        const operationId = `favicon-refresh:${operationToken}`;
        const created = yield* jobs.createJob({
            jobId,
            outboxId,
            operationId,
            feedId,
            cutoff: Math.max(0, now - FAVICON_STALE_AFTER_MS),
            force,
            maxAttempts: FAVICON_QUEUE_MAX_ATTEMPTS,
            now,
        });
        return created ? operationId : null;
    });

    /** Creates jobs for up to `count` subscribed feeds with a stale favicon. */
    const reserveStale = Effect.fn('faviconOrchestrator.reserveStale')(
        function* (count: number | undefined, now: number) {
            const feedIds = yield* jobs.listStaleFeedIds(
                Math.max(0, now - FAVICON_STALE_AFTER_MS),
                limit(count ?? 1, FAVICON_MAX_DISPATCH),
            );
            let reserved = 0;
            for (const feedId of feedIds) {
                if ((yield* createJob(feedId, now)) !== null) reserved += 1;
            }
            return reserved;
        },
    );

    const dispatchMessage = (
        message: LeasedFaviconOutboxMessage,
        now: number,
    ) =>
        queue.send({ operationId: message.operationId }).pipe(
            Effect.matchCauseEffect({
                onSuccess: () =>
                    orElse(
                        jobs
                            .markDispatched(message, now)
                            .pipe(Effect.as('sent' as const)),
                        // The message was sent but its state is unknown. It
                        // stays leased, and the lease expiry sends the same
                        // operation again.
                        (error) =>
                            reportFailure(
                                spanNames.dispatchFailure,
                                'outbox_mark_dispatched',
                                error,
                            ).pipe(Effect.as('ambiguous' as const)),
                    ),
                onFailure: (cause) => {
                    const errorClass = failureClass(Cause.squash(cause));
                    const release = jobs
                        .releaseOutbox({
                            message,
                            now,
                            availableAt:
                                now +
                                faviconRetryBackoffMs(message.attemptCount + 1),
                            errorClass,
                        })
                        .pipe(Effect.as('released' as const));
                    return reportFailure(
                        spanNames.dispatchFailure,
                        'queue_send',
                        null,
                        { 'app.job.attempt': message.attemptCount + 1 },
                        errorClass,
                    ).pipe(
                        Effect.andThen(
                            orElse(release, (error) =>
                                reportFailure(
                                    spanNames.dispatchFailure,
                                    'outbox_release',
                                    error,
                                ).pipe(Effect.as('ambiguous' as const)),
                            ),
                        ),
                    );
                },
            }),
        );

    /** Leases due outbox messages and sends them to the Queue. */
    const dispatchOutbox = Effect.fn('faviconOrchestrator.dispatchOutbox')(
        function* (count?: number, operationId?: string) {
            const now = yield* Clock.currentTimeMillis;
            const leased = yield* jobs.leaseOutbox({
                owner: `favicon-outbox:${yield* token}`,
                now,
                leaseMs: FAVICON_OUTBOX_LEASE_MS,
                limit: limit(count, FAVICON_MAX_DISPATCH),
                ...(operationId === undefined ? {} : { operationId }),
            });
            const outcomes = yield* Effect.forEach(leased, (message) =>
                dispatchMessage(message, now),
            );
            const tally = (outcome: string) =>
                outcomes.filter((value) => value === outcome).length;
            return {
                leased: leased.length,
                sent: tally('sent'),
                released: tally('released'),
                ambiguous: tally('ambiguous'),
            };
        },
    );

    /**
     * Queues a favicon refresh for the feed and sends it right away. Unless
     * `force`, only a stale favicon is refreshed. Returns false when the feed
     * is not subscribed, already has an active job, or is fresh.
     */
    const scheduleFeed = Effect.fn('faviconOrchestrator.scheduleFeed')(
        function* (feedId: number, force = false) {
            const operationId = yield* createJob(
                feedId,
                yield* Clock.currentTimeMillis,
                force,
            );
            if (operationId === null) return false;
            yield* dispatchOutbox(1, operationId);
            return true;
        },
    );

    const complete = (claim: FaviconJobClaim, reason: string) =>
        Clock.currentTimeMillis.pipe(
            Effect.flatMap((now) => jobs.completeJob(claim, now)),
            Effect.as<FaviconQueueDecision>({ action: 'ack', reason }),
        );

    /** Records a failed refresh: the job retries later or is dead-lettered. */
    const fail = Effect.fn('faviconOrchestrator.fail')(function* (
        claim: FaviconJobClaim,
        error: unknown,
    ) {
        const errorClass = failureClass(error);
        yield* reportFailure(
            spanNames.jobFailure,
            'refresh',
            error,
            {
                'app.feed.id': claim.feedId,
                'app.job.attempt': claim.attemptCount,
                'app.job.max_attempts': claim.maxAttempts,
            },
            errorClass,
        );
        const now = yield* Clock.currentTimeMillis;
        const retryAt = now + faviconRetryBackoffMs(claim.attemptCount);
        const { terminal } = yield* jobs.recordFailure({
            claim,
            now,
            availableAt: retryAt,
            errorClass,
        });
        return terminal
            ? ({ action: 'dead', reason: 'terminal_failure' } as const)
            : retryDecision('retryable_failure', now, retryAt);
    });

    const runClaim = (claim: FaviconJobClaim) =>
        orElse(
            favicons
                .refreshIfStale(claim.feedId)
                .pipe(Effect.andThen(complete(claim, 'succeeded'))),
            (error) =>
                error instanceof FaviconConflict
                    ? complete(claim, 'superseded')
                    : fail(claim, error),
        );

    /**
     * Claims and runs the job a Queue message names, and decides what to do
     * with the message.
     */
    const processQueueMessage = Effect.fn(
        'faviconOrchestrator.processQueueMessage',
    )(function* (body: unknown, owner?: string) {
        const message = decodeFaviconQueueMessage(body);
        if (message === null)
            return { action: 'dead', reason: 'invalid_message' } as const;
        const now = yield* Clock.currentTimeMillis;
        const process = Effect.gen(function* () {
            const result = yield* jobs.claimJob({
                operationId: message.operationId,
                owner: owner ?? `favicon-job:${yield* token}`,
                now,
                leaseMs: FAVICON_JOB_LEASE_MS,
            });
            switch (result.type) {
                case 'completed':
                    return { action: 'ack', reason: result.state } as const;
                case 'dead':
                    return { action: 'dead', reason: result.state } as const;
                case 'missing':
                    return { action: 'dead', reason: 'missing_job' } as const;
                case 'busy':
                    return retryDecision('job_busy', now, result.retryAt);
                case 'unavailable':
                    return retryDecision(
                        'job_unavailable',
                        now,
                        result.retryAt,
                    );
                case 'claimed':
                    return yield* runClaim(result.claim);
            }
        });
        return yield* orElse(process, (error) =>
            reportFailure(spanNames.jobFailure, 'orchestration', error).pipe(
                Effect.as(
                    retryDecision('orchestration_error', now, now + 30_000),
                ),
            ),
        );
    });

    /**
     * The Cron pass: ends expired leases, resends lost deliveries, creates
     * jobs for stale favicons, dispatches the outbox, and deletes old
     * finished jobs.
     */
    const runCron = Effect.fn('faviconOrchestrator.runCron')(function* (
        input: {
            readonly reserveLimit?: number;
            readonly dispatchLimit?: number;
            readonly recoveryLimit?: number;
        } = {},
    ) {
        const now = yield* Clock.currentTimeMillis;
        const recoveryLimit = limit(input.recoveryLimit, FAVICON_MAX_DISPATCH);
        const recoveredJobs = yield* jobs.recoverStaleJobs(now, recoveryLimit);
        const reconciled = yield* jobs.reconcileStrandedJobs({
            now,
            staleBefore: Math.max(0, now - FAVICON_REDRIVE_AGE_MS),
            limit: recoveryLimit,
        });
        const reservedJobs = yield* reserveStale(input.reserveLimit, now);
        const dispatched = yield* dispatchOutbox(input.dispatchLimit);
        const deletedJobs = yield* jobs.cleanupTerminalJobs(
            Math.max(0, now - FAVICON_TERMINAL_JOB_RETENTION_MS),
            recoveryLimit,
        );
        return {
            deletedJobs,
            recoveredJobs,
            redrivenJobs: reconciled.redriven,
            deadLetteredJobs: reconciled.deadLettered,
            reservedJobs,
            dispatched,
        };
    });

    return { scheduleFeed, processQueueMessage, runCron };
});

/** Runs favicon refreshes through the durable job outbox and the Queue. */
export class FaviconOrchestrator extends Context.Service<FaviconOrchestrator>()(
    'larafeed/FaviconOrchestrator',
    { make },
) {
    static readonly layer = Layer.effect(FaviconOrchestrator, make);
}
