import { Effect } from 'effect';

import { servicesPerEnv } from '../http/route';
import { recordCronResult, recordQueueDecision } from '../observability';
import { singleQueueMessage } from '../queue';
import { Opml, type OpmlQueueDecision, opmlLayer } from './service';

const MAX_QUEUE_DELAY_SECONDS = 12 * 60 * 60;

const provideOpml = servicesPerEnv(opmlLayer);

const applyDecision = (
    message: Message<unknown>,
    decision: OpmlQueueDecision,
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

export const handleOpmlQueue = async (
    batch: MessageBatch<unknown>,
    env: Env,
): Promise<void> => {
    const message = singleQueueMessage(batch);
    if (message === null) {
        recordQueueDecision('opml', {
            action: 'dead',
            reason: 'invalid_batch',
        });
        return;
    }

    const decision = await Effect.runPromise(
        Opml.use((opml) =>
            opml.processQueueMessage(message.body, `opml-queue:${message.id}`),
        ).pipe(provideOpml(env)),
    );
    recordQueueDecision('opml', decision);
    applyDecision(message, decision);
};

/** Recovers stalled imports, and dispatches their work when enabled. */
export const handleOpmlCron = async (env: Env): Promise<void> => {
    const result = await Effect.runPromise(
        Opml.use((opml) => opml.runCron({ dispatch: opml.importEnabled })).pipe(
            provideOpml(env),
        ),
    );
    recordCronResult(
        'opml',
        {
            'app.cron.recovered_jobs': result.recoveredJobs,
            'app.cron.recovered_imports': result.recoveredImports,
            'app.cron.redispatched_jobs': result.redispatchedJobs,
            'app.cron.dispatched_messages': result.dispatched.sent,
            'app.cron.released_messages': result.dispatched.released,
            'app.cron.ambiguous_messages': result.dispatched.ambiguous,
        },
        result.dispatched.released > 0 || result.dispatched.ambiguous > 0,
    );
};
