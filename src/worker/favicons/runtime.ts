import { Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { servicesPerEnv } from '../http/route';
import { startInstances } from '../workflows';
import { FaviconAssets } from './assets';
import { faviconDarknessEnabled } from './darkness';
import { Favicons } from './service';

/** The favicon services. They still need the Database. */
export const faviconLayer = (env: Env) =>
    Favicons.layer({
        images: env.IMAGES,
        start: startInstances(env.FAVICON_REFRESH_WORKFLOW, {
            success: '1 day',
            // An errored instance keeps its ID taken, so keep it briefly.
            error: '1 day',
        }),
    }).pipe(Layer.provideMerge(FaviconAssets.layer));

const provideServices = servicesPerEnv((env) =>
    faviconLayer(env).pipe(Layer.provideMerge(Database.layer(env.DB))),
);

/** Runs a favicon program; it needs the Images binding. */
export const runFavicons = <A, E>(
    env: Env,
    program: Effect.Effect<A, E, Favicons | FaviconAssets | Database>,
): Promise<A> => {
    if (!faviconDarknessEnabled(env))
        throw new Error('Favicon refresh requires IMAGES_ENABLED=true');
    return Effect.runPromise(program.pipe(provideServices(env)));
};

/** Favicon scheduling for other modules. */
export const makeFaviconRuntime = (env: Env) => {
    if (!faviconDarknessEnabled(env))
        throw new Error('Favicon refresh requires IMAGES_ENABLED=true');
    return {
        /** Starts a refresh of a stale favicon; false when none was needed. */
        scheduleFeed: (feedId: number): Promise<boolean> =>
            runFavicons(
                env,
                Favicons.use((favicons) => favicons.scheduleFeed(feedId)),
            ),
    };
};
