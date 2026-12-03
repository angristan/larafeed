import { Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { servicesPerEnv } from '../http/route';
import { FaviconAssets } from './assets';
import { faviconDarknessEnabled } from './darkness';
import { FaviconJobs } from './job-repository';
import { FaviconOrchestrator, FaviconQueue } from './orchestration';
import { Favicons } from './service';

/** The favicon services. They still need the Database. */
export const faviconLayer = (env: Env) =>
    FaviconOrchestrator.layer.pipe(
        Layer.provideMerge(Favicons.layer({ images: env.IMAGES })),
        Layer.provideMerge(
            Layer.mergeAll(
                FaviconJobs.layer,
                FaviconAssets.layer,
                FaviconQueue.layer(env.FAVICON_REFRESH_QUEUE),
            ),
        ),
    );

const provideServices = servicesPerEnv((env) =>
    faviconLayer(env).pipe(Layer.provideMerge(Database.layer(env.DB))),
);

/** Runs a favicon job program; it needs the Images binding. */
export const runFaviconJobs = <A, E>(
    env: Env,
    program: Effect.Effect<
        A,
        E,
        FaviconOrchestrator | FaviconAssets | Database
    >,
): Promise<A> => {
    if (!faviconDarknessEnabled(env))
        throw new Error('Queued favicon refresh requires IMAGES_ENABLED=true');
    return Effect.runPromise(program.pipe(provideServices(env)));
};

/**
 * Favicon scheduling for other modules. `options.now` is ignored: the
 * favicon services read the Effect Clock.
 */
export const makeFaviconRuntime = (
    env: Env,
    _options: { readonly now?: () => number } = {},
) => {
    if (!faviconDarknessEnabled(env))
        throw new Error('Queued favicon refresh requires IMAGES_ENABLED=true');
    return {
        orchestrator: {
            /** Queues a favicon refresh; false when none was needed. */
            scheduleFeed: (feedId: number, force = false): Promise<boolean> =>
                runFaviconJobs(
                    env,
                    FaviconOrchestrator.use((orchestrator) =>
                        orchestrator.scheduleFeed(feedId, force),
                    ),
                ),
        },
    };
};
