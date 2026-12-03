import {
    WorkflowEntrypoint,
    type WorkflowEvent,
    type WorkflowStep,
    type WorkflowStepConfig,
} from 'cloudflare:workers';
import { Effect } from 'effect';

import { servicesPerEnv } from '../http/route';
import { Opml, opmlLayer } from './service';
import { OPML_ITEM_ATTEMPTS, type OpmlImportParams } from './types';

/** Feeds discovered at the same time within one import. */
const ITEM_CONCURRENCY = 4;

const ITEM_STEP: WorkflowStepConfig = {
    retries: {
        limit: OPML_ITEM_ATTEMPTS - 1,
        delay: '30 seconds',
        backoff: 'exponential',
    },
    timeout: '5 minutes',
};

const provideOpml = servicesPerEnv(opmlLayer);

/**
 * Imports the feeds of one OPML file. Each feed is a step: the platform
 * stores its result and retries it with backoff, so a failed feed never
 * restarts the others.
 */
export class OpmlImportWorkflow extends WorkflowEntrypoint<
    Env,
    OpmlImportParams
> {
    override async run(
        event: WorkflowEvent<OpmlImportParams>,
        step: WorkflowStep,
    ) {
        const { importId } = event.payload;
        const run = <A>(effect: Effect.Effect<A, unknown, Opml>) =>
            Effect.runPromise(effect.pipe(provideOpml(this.env)));

        const itemIds = await step.do('start import', () =>
            run(Opml.use((opml) => opml.startImport(importId))),
        );

        const importItem = async (itemId: number) => {
            try {
                return await step.do(
                    `import item ${itemId}`,
                    ITEM_STEP,
                    ({ attempt }) =>
                        run(
                            Opml.use((opml) =>
                                opml.importItem(itemId, {
                                    lastAttempt: attempt >= OPML_ITEM_ATTEMPTS,
                                }),
                            ),
                        ),
                );
            } catch (error) {
                // Every attempt failed: record the item as failed and go on.
                await step.do(`give up on item ${itemId}`, () =>
                    run(
                        Opml.use((opml) =>
                            opml.giveUpItem({
                                importId,
                                itemId,
                                errorClass:
                                    error instanceof Error
                                        ? error.name
                                        : 'opml_processing_error',
                            }),
                        ),
                    ),
                );
                return 'failed' as const;
            }
        };

        const outcomes = [];
        for (let i = 0; i < itemIds.length; i += ITEM_CONCURRENCY) {
            const chunk = itemIds.slice(i, i + ITEM_CONCURRENCY);
            outcomes.push(...(await Promise.all(chunk.map(importItem))));
        }
        return {
            succeeded: outcomes.filter((o) => o === 'succeeded').length,
            skipped: outcomes.filter((o) => o === 'skipped').length,
            failed: outcomes.filter((o) => o === 'failed').length,
        };
    }
}
