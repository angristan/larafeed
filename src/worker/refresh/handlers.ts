import { Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { servicesPerEnv } from '../http/route';
import { recordCronResult } from '../observability';
import { RefreshConfig, refreshLayer } from './runtime';
import { Refresh } from './service';

export const provideRefresh = servicesPerEnv((env) =>
    refreshLayer(env).pipe(Layer.provide(Database.layer(env.DB))),
);

/** Starts a refresh for each due feed and deletes old refresh history. */
export const handleRefreshCron = async (
    _controller: ScheduledController,
    env: Env,
): Promise<void> => {
    const result = await Effect.runPromise(
        Effect.gen(function* () {
            const config = yield* RefreshConfig;
            const refresh = yield* Refresh;
            const scheduled = config.schedulerEnabled
                ? yield* refresh.scheduleDue(config.dueLimit)
                : { due: 0, started: 0 };
            const historyDeleted = yield* refresh.cleanupHistory(100);
            return { ...scheduled, historyDeleted };
        }).pipe(provideRefresh(env)),
    );
    recordCronResult('refresh', {
        'app.cron.due_feeds': result.due,
        'app.cron.started_refreshes': result.started,
        'app.cron.history_deleted': result.historyDeleted,
    });
};
