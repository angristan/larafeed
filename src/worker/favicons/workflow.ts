import {
    WorkflowEntrypoint,
    type WorkflowEvent,
    type WorkflowStep,
    type WorkflowStepConfig,
} from 'cloudflare:workers';

import { runFavicons } from './runtime';
import { type FaviconRefreshTarget, Favicons } from './service';

/** 6 attempts, 30 seconds to 8 minutes apart. */
const REFRESH_STEP: WorkflowStepConfig = {
    retries: { limit: 5, delay: '30 seconds', backoff: 'exponential' },
    timeout: '2 minutes',
};

/**
 * Refreshes the favicon of one feed. The cron starts one instance per
 * stale favicon; a feed refresh, a new subscription, or the refresh button
 * start one too.
 */
export class FaviconRefreshWorkflow extends WorkflowEntrypoint<
    Env,
    FaviconRefreshTarget
> {
    override async run(
        event: WorkflowEvent<FaviconRefreshTarget>,
        step: WorkflowStep,
    ) {
        const target = event.payload;
        try {
            return await step.do('refresh favicon', REFRESH_STEP, () =>
                runFavicons(
                    this.env,
                    Favicons.use((favicons) => favicons.refreshTarget(target)),
                ),
            );
        } catch {
            // Every attempt failed: try again tomorrow, not on the next cron.
            await step.do('give up', () =>
                runFavicons(
                    this.env,
                    Favicons.use((favicons) => favicons.postpone(target)),
                ),
            );
            return 'failed' as const;
        }
    }
}
