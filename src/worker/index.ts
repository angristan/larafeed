import { app } from './app';
import { handleFaviconCron } from './favicons/cron';
import { handleFaviconQueue } from './favicons/handlers';
import type { FaviconQueueMessage } from './favicons/job-types';
import { operationNames, traceOperation } from './observability';
import { handleOpmlCron } from './opml';
import { handleRefreshCron } from './refresh/handlers';
import { runScheduledSubsystems } from './scheduled';
import { handleSearchIndexCron } from './search/indexer';

export { app, createApp } from './app';
export { OpmlImportWorkflow } from './opml/workflow';
export { FeedRefreshWorkflow } from './refresh/workflow';

export default {
    fetch: app.fetch,
    queue: async (batch, env) => {
        const name = env.FAVICON_REFRESH_QUEUE_NAME;
        if (name.length === 0 || name.trim() !== name) {
            throw new Error('Invalid Queue configuration');
        }
        if (batch.queue === name) {
            await traceOperation(
                operationNames.faviconQueue,
                'queue',
                { batchSize: batch.messages.length },
                () => handleFaviconQueue(batch, env),
            );
            return;
        }
        throw new Error('Unknown Queue binding');
    },
    scheduled: async (controller, env) => {
        await runScheduledSubsystems([
            () =>
                traceOperation(
                    operationNames.refreshCron,
                    'scheduled',
                    {},
                    () => handleRefreshCron(controller, env),
                ),
            () =>
                traceOperation(operationNames.opmlCron, 'scheduled', {}, () =>
                    handleOpmlCron(env),
                ),
            () =>
                traceOperation(
                    operationNames.faviconCron,
                    'scheduled',
                    {},
                    () => handleFaviconCron(env),
                ),
            // Last: indexing is the least urgent work in the tick.
            async () => {
                await traceOperation(
                    operationNames.searchCron,
                    'scheduled',
                    {},
                    () => handleSearchIndexCron(env),
                );
            },
        ]);
    },
} satisfies ExportedHandler<Env, FaviconQueueMessage>;
