import { Effect, Layer } from 'effect';
import { TestClock } from 'effect/testing';
import { describe, expect, it, vi } from 'vitest';

import { FaviconJobs } from './job-repository';
import {
    decodeFaviconQueueMessage,
    FaviconOrchestrator,
    FaviconQueue,
    faviconRetryBackoffMs,
} from './orchestration';
import { Favicons } from './service';

type Jobs = FaviconJobs['Service'];

const jobs = (overrides: Partial<Jobs> = {}): Jobs => ({
    listStaleFeedIds: () => Effect.succeed([]),
    createJob: () => Effect.succeed(false),
    leaseOutbox: () => Effect.succeed([]),
    markDispatched: () => Effect.void,
    releaseOutbox: () => Effect.void,
    claimJob: () => Effect.succeed({ type: 'missing' } as const),
    completeJob: () => Effect.void,
    recordFailure: () => Effect.succeed({ terminal: false }),
    recoverStaleJobs: () => Effect.succeed(0),
    cleanupTerminalJobs: () => Effect.succeed(0),
    reconcileStrandedJobs: () =>
        Effect.succeed({ redriven: 0, deadLettered: 0 }),
    ...overrides,
});

/** Runs `use` on an orchestrator over the fakes, at time 1_000. */
const run = <A, E>(
    services: {
        readonly jobs: Jobs;
        readonly send?: FaviconQueue['Service']['send'];
        readonly refreshIfStale?: Favicons['Service']['refreshIfStale'];
    },
    use: (orchestrator: FaviconOrchestrator['Service']) => Effect.Effect<A, E>,
) =>
    Effect.runPromise(
        TestClock.setTime(1_000).pipe(
            Effect.andThen(FaviconOrchestrator.use(use)),
            Effect.provide(
                FaviconOrchestrator.layer.pipe(
                    Layer.provide(
                        Layer.mergeAll(
                            Layer.succeed(FaviconJobs, services.jobs),
                            Layer.succeed(FaviconQueue, {
                                send: services.send ?? (() => Effect.void),
                            }),
                            Layer.succeed(Favicons, {
                                findOwned: () => Effect.die('unused'),
                                refreshIfStale:
                                    services.refreshIfStale ??
                                    (() => Effect.succeed(null)),
                            } as unknown as Favicons['Service']),
                        ),
                    ),
                ),
            ),
            Effect.provide(TestClock.layer()),
        ),
    );

const claim = {
    jobId: 10,
    operationId: 'favicon-refresh:one',
    feedId: 20,
    attemptCount: 1,
    maxAttempts: 6,
    leaseOwner: 'consumer',
    leaseExpiresAt: 301_000,
};

describe('favicon Queue orchestration', () => {
    it('accepts only one opaque operation ID', () => {
        expect(
            decodeFaviconQueueMessage({ operationId: 'favicon-refresh:one' }),
        ).toEqual({ operationId: 'favicon-refresh:one' });
        for (const value of [
            null,
            {},
            { operationId: '' },
            { operationId: 'one', feedId: 2 },
            { feedId: 2 },
        ]) {
            expect(decodeFaviconQueueMessage(value)).toBeNull();
        }
        expect(faviconRetryBackoffMs(1)).toBe(30_000);
        expect(faviconRetryBackoffMs(100)).toBe(6 * 60 * 60_000);
    });

    it('creates one durable operation and immediately dispatches it', async () => {
        let operationId = '';
        const createJob = vi.fn((input: { readonly operationId: string }) => {
            operationId = input.operationId;
            return Effect.succeed(true);
        });
        const markDispatched = vi.fn(() => Effect.void);
        const send = vi.fn(() => Effect.void);
        const leaseOutbox = vi.fn(() =>
            Effect.succeed([
                {
                    id: 2,
                    jobId: 1,
                    operationId,
                    attemptCount: 0,
                    leaseOwner: 'favicon-outbox:owner',
                    leaseExpiresAt: 61_000,
                },
            ]),
        );

        await expect(
            run(
                {
                    jobs: jobs({ createJob, leaseOutbox, markDispatched }),
                    send,
                },
                (orchestrator) => orchestrator.scheduleFeed(20),
            ),
        ).resolves.toBe(true);
        expect(operationId).toMatch(/^favicon-refresh:/u);
        expect(createJob).toHaveBeenCalledWith(
            expect.objectContaining({ feedId: 20, now: 1_000 }),
        );
        expect(leaseOutbox).toHaveBeenCalledWith(
            expect.objectContaining({ operationId, limit: 1 }),
        );
        expect(send).toHaveBeenCalledWith({ operationId });
        expect(markDispatched).toHaveBeenCalledOnce();
    });

    it('completes a successful operation before acknowledging', async () => {
        const completeJob = vi.fn(() => Effect.void);
        const refreshIfStale = vi.fn(() => Effect.succeed(null));

        await expect(
            run(
                {
                    jobs: jobs({
                        claimJob: () =>
                            Effect.succeed({ type: 'claimed', claim } as const),
                        completeJob,
                    }),
                    refreshIfStale,
                },
                (orchestrator) =>
                    orchestrator.processQueueMessage(
                        { operationId: claim.operationId },
                        claim.leaseOwner,
                    ),
            ),
        ).resolves.toEqual({ action: 'ack', reason: 'succeeded' });
        expect(refreshIfStale).toHaveBeenCalledWith(claim.feedId);
        expect(completeJob).toHaveBeenCalledWith(claim, 1_000);
    });

    it('records an isolated retry without completing the job', async () => {
        const completeJob = vi.fn(() => Effect.void);
        const recordFailure = vi.fn(() => Effect.succeed({ terminal: false }));

        await expect(
            run(
                {
                    jobs: jobs({
                        claimJob: () =>
                            Effect.succeed({ type: 'claimed', claim } as const),
                        completeJob,
                        recordFailure,
                    }),
                    refreshIfStale: () =>
                        Effect.die(new Error('publisher unavailable')),
                },
                (orchestrator) =>
                    orchestrator.processQueueMessage(
                        { operationId: claim.operationId },
                        claim.leaseOwner,
                    ),
            ),
        ).resolves.toEqual({
            action: 'retry',
            reason: 'retryable_failure',
            retryDelaySeconds: 30,
        });
        expect(recordFailure).toHaveBeenCalledWith({
            claim,
            now: 1_000,
            availableAt: 31_000,
            errorClass: 'Error',
        });
        expect(completeJob).not.toHaveBeenCalled();
    });
});
