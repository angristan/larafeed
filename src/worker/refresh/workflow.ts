import {
    WorkflowEntrypoint,
    type WorkflowEvent,
    type WorkflowStep,
    type WorkflowStepConfig,
} from 'cloudflare:workers';
import { Effect } from 'effect';

import { provideRefresh } from './handlers';
import { Refresh } from './service';
import type { RefreshTarget } from './types';

/**
 * Retries cover D1 and runtime errors. A failed fetch is not one: the
 * refresh stores it and the feed's backoff decides when to try again.
 */
const REFRESH_STEP: WorkflowStepConfig = {
    retries: { limit: 3, delay: '30 seconds', backoff: 'exponential' },
    timeout: '5 minutes',
};

/**
 * Refreshes one feed at one slot of its schedule. The cron starts one
 * instance per due feed; a manual refresh starts one too. Running a step
 * again after a commit stores nothing more.
 */
export class FeedRefreshWorkflow extends WorkflowEntrypoint<
    Env,
    RefreshTarget
> {
    override async run(
        event: WorkflowEvent<RefreshTarget>,
        step: WorkflowStep,
    ) {
        const target = event.payload;
        const run = <A>(effect: Effect.Effect<A, unknown, Refresh>) =>
            Effect.runPromise(effect.pipe(provideRefresh(this.env)));

        const outcome = await step.do('refresh feed', REFRESH_STEP, () =>
            run(Refresh.use((refresh) => refresh.refreshFeed(target))),
        );
        if (outcome === 'succeeded' || outcome === 'not_modified') {
            await step.do('schedule favicon', () =>
                run(
                    Refresh.use((refresh) =>
                        refresh.scheduleFavicon(target.feedId),
                    ),
                ),
            );
        }
        return outcome;
    }
}
