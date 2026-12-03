import { env } from 'cloudflare:workers';
import { Clock, Effect } from 'effect';

import { Database } from '../db/database';

/**
 * Runs `effect` with Effect's clock reading `now`. Sleeps and monotonic time
 * stay on the real clock. A plain Clock value avoids building a TestClock
 * layer on each call, which cost more than a D1 write in the bulk tests.
 */
export const atTime =
    (now: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.clockWith((clock) =>
            Effect.provideService(effect, Clock.Clock, {
                currentTimeMillisUnsafe: () => now,
                currentTimeMillis: Effect.succeed(now),
                currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
                currentTimeNanos: Effect.succeed(BigInt(now) * 1_000_000n),
                monotonicTimeNanosUnsafe: () =>
                    clock.monotonicTimeNanosUnsafe(),
                monotonicTimeNanos: clock.monotonicTimeNanos,
                sleep: (duration) => clock.sleep(duration),
            }),
        );

/** Builds a service from the test D1 database, or from `database`. */
export const buildService = <A, E>(
    make: Effect.Effect<A, E, Database>,
    database: D1Database = env.DB,
): A => Effect.runSync(make.pipe(Effect.provide(Database.layer(database))));
