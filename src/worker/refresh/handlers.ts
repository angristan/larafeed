import { Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { servicesPerEnv } from '../http/route';
import { JobOrchestrator, type QueueDecision } from '../jobs';
import { recordCronResult, recordQueueDecision } from '../observability';
import { singleQueueMessage } from '../queue';
import { RefreshConfig, refreshLayer } from './runtime';

const provideRefresh = servicesPerEnv((env) =>
    refreshLayer(env).pipe(Layer.provide(Database.layer(env.DB))),
);

const MAX_QUEUE_DELAY_SECONDS = 12 * 60 * 60;

const applyDecision = (
    message: Message<unknown>,
    decision: QueueDecision,
): void => {
    if (decision.action === 'retry') {
        message.retry({
            delaySeconds: Math.max(
                1,
                Math.min(
                    MAX_QUEUE_DELAY_SECONDS,
                    Math.trunc(decision.retryDelaySeconds),
                ),
            ),
        });
        return;
    }

    message.ack();
};

export const handleRefreshQueue = async (
    batch: MessageBatch<unknown>,
    env: Env,
): Promise<void> => {
    const message = singleQueueMessage(batch);
    if (message === null) {
        recordQueueDecision('refresh', {
            action: 'dead',
            reason: 'invalid_batch',
        });
        return;
    }

    const decision = await Effect.runPromise(
        JobOrchestrator.use((jobs) =>
            jobs.processQueueMessage(message.body, `queue:${message.id}`),
        ).pipe(provideRefresh(env)),
    );
    recordQueueDecision('refresh', decision);
    applyDecision(message, decision);
};

export const handleRefreshCron = async (
    _controller: ScheduledController,
    env: Env,
): Promise<void> => {
    const result = await Effect.runPromise(
        Effect.gen(function* () {
            const config = yield* RefreshConfig;
            const jobs = yield* JobOrchestrator;
            return yield* jobs.runCron({
                reserve: config.schedulerEnabled,
                dispatch: config.dispatchEnabled,
                dueLimit: config.dueLimit,
                dispatchLimit: Math.min(100, config.dueLimit * 2),
                staleLeaseLimit: config.dueLimit,
                redriveLimit: config.dueLimit,
                cleanupLimit: 100,
                jobCleanupLimit: 100,
            });
        }).pipe(provideRefresh(env)),
    );
    recordCronResult(
        'refresh',
        {
            'app.cron.recovered_jobs': result.recoveredJobs,
            'app.cron.redriven_jobs': result.redrivenJobs,
            'app.cron.dead_lettered_jobs': result.deadLetteredJobs,
            'app.cron.reserved_jobs': result.reservedJobs,
            'app.cron.dispatched_messages': result.dispatched.sent,
            'app.cron.released_messages': result.dispatched.released,
            'app.cron.ambiguous_messages': result.dispatched.ambiguous,
            'app.cron.history_deleted': result.refreshHistoryDeleted,
            'app.cron.jobs_deleted': result.terminalJobsDeleted,
        },
        result.deadLetteredJobs > 0 ||
            result.dispatched.released > 0 ||
            result.dispatched.ambiguous > 0,
    );
};
