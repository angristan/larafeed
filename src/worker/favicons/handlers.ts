import { recordQueueDecision } from '../observability';
import { singleQueueMessage } from '../queue';
import { FaviconOrchestrator } from './orchestration';
import { runFaviconJobs } from './runtime';

const MAX_QUEUE_DELAY_SECONDS = 12 * 60 * 60;

export const handleFaviconQueue = async (
    batch: MessageBatch<unknown>,
    env: Env,
): Promise<void> => {
    const message = singleQueueMessage(batch);
    if (message === null) {
        recordQueueDecision('favicon', {
            action: 'dead',
            reason: 'invalid_batch',
        });
        return;
    }

    const decision = await runFaviconJobs(
        env,
        FaviconOrchestrator.use((orchestrator) =>
            orchestrator.processQueueMessage(
                message.body,
                `favicon-queue:${message.id}`,
            ),
        ),
    );
    recordQueueDecision('favicon', decision);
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
