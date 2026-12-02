import { env } from 'cloudflare:workers';
import { Effect } from 'effect';
import { TestClock } from 'effect/testing';

import { Database } from '../db/database';

/** Runs `effect` with Effect's clock set to `now`. */
export const atTime =
    (now: number) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        TestClock.setTime(now).pipe(
            Effect.andThen(effect),
            Effect.provide(TestClock.layer()),
        );

/** Builds a service from the test D1 database, or from `database`. */
export const buildService = <A, E>(
    make: Effect.Effect<A, E, Database>,
    database: D1Database = env.DB,
): A => Effect.runSync(make.pipe(Effect.provide(Database.layer(database))));
