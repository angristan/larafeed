import { Cause, Clock, Effect } from 'effect';

import {
    recordCronResult,
    recordHandledFailure,
    safeErrorClass,
    spanNames,
} from '../observability';
import { FaviconAssets } from './assets';
import { runFavicons } from './runtime';
import { Favicons } from './service';

export const FAVICON_CRON_LIMIT = 20;
export const FAVICON_ORPHAN_CLEANUP_LIMIT = 100;
export const FAVICON_ORPHAN_RETENTION_MS = 30 * 24 * 60 * 60_000;

export const faviconRefreshEnabled = (
    env: Pick<Env, 'FAVICON_REFRESH_ENABLED'>,
): boolean => env.FAVICON_REFRESH_ENABLED === 'true';

/** Deletes old unreferenced assets. Returns null when that failed. */
const deleteOrphans = Effect.gen(function* () {
    const assets = yield* FaviconAssets;
    const now = yield* Clock.currentTimeMillis;
    return yield* assets.deleteOrphans(
        now - FAVICON_ORPHAN_RETENTION_MS,
        FAVICON_ORPHAN_CLEANUP_LIMIT,
    );
}).pipe(
    Effect.catchCause((cause) =>
        Effect.sync(() => {
            recordHandledFailure(
                spanNames.jobFailure,
                {
                    'app.subsystem': 'favicon',
                    'app.failure.stage': 'asset_cleanup',
                },
                {
                    errorClass: safeErrorClass(Cause.squash(cause)),
                    stage: 'asset_cleanup',
                    retryable: true,
                },
            );
            return null;
        }),
    ),
);

export const handleFaviconCron = async (env: Env): Promise<void> => {
    if (!faviconRefreshEnabled(env)) {
        recordCronResult('favicon', { 'app.cron.enabled': false });
        return;
    }

    const [scheduled, deletedOrphans] = await runFavicons(
        env,
        Effect.all([
            Favicons.use((favicons) =>
                favicons.scheduleStale(FAVICON_CRON_LIMIT),
            ),
            deleteOrphans,
        ]),
    );
    recordCronResult(
        'favicon',
        {
            'app.cron.enabled': true,
            'app.cron.stale_favicons': scheduled.stale,
            'app.cron.started_refreshes': scheduled.started,
            'app.cron.deleted_orphans': deletedOrphans ?? 0,
        },
        deletedOrphans === null,
    );
};
