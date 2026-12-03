import { and, eq, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';
import { generateRandomToken } from '../auth/crypto';
import { Database } from '../db/database';
import { feedSubscriptions } from '../db/schema';
import { NotFound, RateLimited, ValidationError } from '../errors';
import { ManualRefreshCooldownError } from './errors';
import { RefreshUnavailable } from './runtime';
import { Refresh } from './service';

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
    const refresh = yield* Refresh;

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

    /**
     * The workflow instance ID. The same key from the same user for the
     * same feed names the same instance.
     */
    const instanceId = Effect.fnUntraced(function* (
        userId: number,
        feedId: number,
        key: string | null,
    ) {
        if (key !== null && (key.length === 0 || key.length > 128)) {
            return yield* new ValidationError();
        }
        const suffix =
            key === null
                ? yield* generateRandomToken().pipe(
                      Effect.mapError(
                          (cause) => new RefreshUnavailable({ cause }),
                      ),
                  )
                : (yield* sha256Hex(`${userId}:${key}`)).slice(0, 32);
        return `refresh-manual-${feedId}-${suffix}`;
    });

    /** Starts a refresh of a feed the user follows. */
    const request = Effect.fn('refresh.requestManual')(function* (
        userId: number,
        feedId: number,
        idempotencyKey: string | null,
    ) {
        if (!(yield* isSubscribed(userId, feedId))) {
            return yield* new NotFound();
        }
        yield* limit(userId);
        const id = yield* instanceId(userId, feedId, idempotencyKey);
        return yield* refresh.requestManual(feedId, id).pipe(
            Effect.catchIf(
                (error) => !(error instanceof ManualRefreshCooldownError),
                (cause) => Effect.fail(new RefreshUnavailable({ cause })),
            ),
        );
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
