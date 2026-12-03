import { Effect } from 'effect';

import { servicesPerEnv } from '../http/route';
import { recordCronResult } from '../observability';
import { Opml, opmlLayer } from './service';

const provideOpml = servicesPerEnv(opmlLayer);

/** Fails imports whose workflow never started. */
export const handleOpmlCron = async (env: Env): Promise<void> => {
    const result = await Effect.runPromise(
        Opml.use((opml) => opml.runCron()).pipe(provideOpml(env)),
    );
    recordCronResult(
        'opml',
        { 'app.cron.failed_imports': result.failedImports },
        result.failedImports > 0,
    );
};
