import { and, eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { feedSubscriptions } from '../db/schema';
import { NotFound, RateLimited, ValidationError } from '../errors';
import { JobOrchestrator } from '../jobs';
import { RefreshConfig, RefreshUnavailable } from './runtime';

const sha256Hex = (text: string) =>
    Effect.tryPromise({
        try: () =>
            crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)),
        catch: (cause) => new RefreshUnavailable({ cause }),
    }).pipe(
        Effect.map((digest) =>
            Array.from(new Uint8Array(digest), (byte) =>
                byte.toString(16).padStart(2, '0'),
            ).join(''),
        ),
    );

const make = Effect.fnUntraced(function* (limiter: Pick<RateLimit, 'limit'>) {
    const { db, query } = yield* Database;
    const jobs = yield* JobOrchestrator;
    const config = yield* RefreshConfig;

    const isSubscribed = (userId: number, feedId: number) =>
        query(
            db
                .select({ subscribed: sql`1` })
                .from(feedSubscriptions)
                .where(
                    and(
                        eq(feedSubscriptions.userId, userId),
                        eq(feedSubscriptions.feedId, feedId),
                    ),
                )
                .get(),
        ).pipe(Effect.map((row) => row !== undefined));

    const limit = (userId: number) =>
        Effect.tryPromise({
            try: () => limiter.limit({ key: `refresh:${userId}` }),
            catch: (cause) => new RefreshUnavailable({ cause }),
        }).pipe(
            Effect.flatMap(({ success }) =>
                success ? Effect.void : Effect.fail(new RateLimited()),
            ),
        );

    /** The same key for the same user and feed names the same operation. */
    const idempotentOperation = (
        userId: number,
        feedId: number,
        key: string | null,
    ) => {
        if (key === null) return Effect.succeed(undefined);
        if (key.length === 0 || key.length > 128) {
            return Effect.fail(new ValidationError());
        }
        return sha256Hex(key).pipe(
            Effect.map(
                (hash) => `feed-refresh:manual:${userId}:${feedId}:${hash}`,
            ),
        );
    };

    /**
     * Queues a refresh of a feed the user follows and, when dispatch is
     * enabled, sends it to the queue right away.
     */
    const request = Effect.fn('refresh.requestManual')(function* (
        userId: number,
        feedId: number,
        idempotencyKey: string | null,
    ) {
        if (!(yield* isSubscribed(userId, feedId))) {
            return yield* new NotFound();
        }
        yield* limit(userId);
        const operationId = yield* idempotentOperation(
            userId,
            feedId,
            idempotencyKey,
        );
        const command = yield* jobs.requestManualRefresh(feedId, operationId);
        if (config.dispatchEnabled) {
            yield* jobs
                .dispatchOutbox(1)
                .pipe(
                    Effect.mapError(
                        (cause) => new RefreshUnavailable({ cause }),
                    ),
                );
        }
        return command;
    });

    return { request };
});

export class ManualRefresh extends Context.Service<ManualRefresh>()(
    'larafeed/ManualRefresh',
    { make },
) {
    static readonly layer = (limiter: Pick<RateLimit, 'limit'>) =>
        Layer.effect(ManualRefresh, make(limiter));
}
