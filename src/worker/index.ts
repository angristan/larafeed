import { app } from './app';
import { handleFaviconCron } from './favicons/cron';
import { operationNames, traceOperation } from './observability';
import { handleOpmlCron } from './opml';
import { handleRefreshCron } from './refresh/handlers';
import { runScheduledSubsystems } from './scheduled';
import { handleSearchIndexCron } from './search/indexer';

export { app, createApp } from './app';
export { FaviconRefreshWorkflow } from './favicons/workflow';
export { OpmlImportWorkflow } from './opml/workflow';
export { FeedRefreshWorkflow } from './refresh/workflow';

export default {
    fetch: app.fetch,
    scheduled: async (controller, env) => {
        await runScheduledSubsystems([
            () =>
                traceOperation(operationNames.refreshCron, () =>
                    handleRefreshCron(controller, env),
                ),
            () =>
                traceOperation(operationNames.opmlCron, () =>
                    handleOpmlCron(env),
                ),
            () =>
                traceOperation(operationNames.faviconCron, () =>
                    handleFaviconCron(env),
                ),
            // Last: indexing is the least urgent work in the tick.
            async () => {
                await traceOperation(operationNames.searchCron, () =>
                    handleSearchIndexCron(env),
                );
            },
        ]);
    },
} satisfies ExportedHandler<Env>;
