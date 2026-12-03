import { and, eq, exists, isNull, lt, or, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import { generateRandomToken } from '../auth/crypto';
import { Database } from '../db/database';
import { feedSubscriptions, feeds } from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import {
    FaviconAssetCandidateError,
    FaviconAssets,
    normalizeFavicon,
} from './assets';
import { type FaviconTarget, selectFavicon } from './discovery';

export const FAVICON_STALE_AFTER_MS = 30 * 24 * 60 * 60_000;
/** A favicon that failed every attempt is tried again after this. */
export const FAVICON_RETRY_AFTER_MS = 24 * 60 * 60_000;
export const MAX_STALE_FAVICONS = 100;

/**
 * A favicon refresh of one feed. `since` is the feed's
 * `favicon_updated_at` when the refresh was planned; the refresh stores
 * its result only while the feed still has that value.
 */
export interface FaviconRefreshTarget {
    readonly feedId: number;
    readonly since: number | null;
}

/** A favicon refresh workflow instance to start. */
export interface FaviconStart {
    readonly id: string;
    readonly target: FaviconRefreshTarget;
}

/**
 * The instance ID of a scheduled refresh: one per feed and
 * `favicon_updated_at`, so the same stale favicon is refreshed once.
 */
export const scheduledFaviconId = ({ feedId, since }: FaviconRefreshTarget) =>
    `favicon-${feedId}-${since ?? 'none'}`;

/** The feed's favicon fields changed while the refresh ran. */
export class FaviconConflict extends Schema.TaggedError<FaviconConflict>()(
    'FaviconConflict',
    {},
) {}

const f = feeds;
const fs = feedSubscriptions;

/** The feed's favicon was never refreshed, or not since `cutoff`. */
export const staleFavicon = (cutoff: number) =>
    or(isNull(f.faviconUpdatedAt), lt(f.faviconUpdatedAt, cutoff));

const faviconFields = {
    feedId: f.id,
    feedUrl: f.feedUrl,
    siteUrl: f.siteUrl,
    feedFaviconUrl: f.feedFaviconUrl,
    faviconUrl: f.faviconUrl,
    faviconAssetHash: f.faviconAssetHash,
    faviconIsDark: f.faviconIsDark,
    faviconUpdatedAt: f.faviconUpdatedAt,
};

/** `column IS value`, which also matches NULL to NULL. */
const same = (column: SQLiteColumn, value: string | number | null): SQL =>
    sql`${column} IS ${value}`;

const make = (options: {
    readonly images: ImagesBinding;
    readonly fetch?: typeof globalThis.fetch;
    /**
     * Starts favicon refresh workflow instances. An ID that already exists
     * is not an error: that refresh already started.
     */
    readonly start: (
        starts: readonly FaviconStart[],
    ) => Effect.Effect<{ readonly started: number }, unknown>;
}) =>
    Effect.gen(function* () {
        const { db, query } = yield* Database;
        const assets = yield* FaviconAssets;
        // Looked up per call: the service outlives a request, cached per env.
        const fetch: typeof globalThis.fetch =
            options.fetch ?? ((input, init) => globalThis.fetch(input, init));
        const subscribed = exists(
            db.select({ one: sql`1` }).from(fs).where(eq(fs.feedId, f.id)),
        );
        const stale = Clock.currentTimeMillis.pipe(
            Effect.map((now) => staleFavicon(now - FAVICON_STALE_AFTER_MS)),
        );

        const store = (bytes: Uint8Array) =>
            Effect.gen(function* () {
                const { asset, isDark } = yield* Effect.tryPromise({
                    try: () => normalizeFavicon(options.images, bytes),
                    catch: (cause) =>
                        cause instanceof FaviconAssetCandidateError
                            ? cause
                            : new FaviconAssetCandidateError({
                                  stage: 'transform',
                                  retryable: true,
                              }),
                });
                const now = yield* Clock.currentTimeMillis;
                return { hash: yield* assets.store(asset, now), isDark };
            });

        /** The feed the user subscribes to, with its favicon fields. */
        const findOwned = Effect.fn('favicons.findOwned')(function* (
            userId: number,
            feedId: number,
        ) {
            const [row] = yield* query(
                db
                    .select(faviconFields)
                    .from(f)
                    .innerJoin(fs, eq(fs.feedId, f.id))
                    .where(and(eq(fs.userId, userId), eq(fs.feedId, feedId))),
            );
            return row ?? (yield* new NotFound());
        });

        /**
         * Selects the feed's favicon and stores it, unless the feed's
         * favicon fields changed meanwhile.
         */
        const refresh = Effect.fn('favicons.refresh')(function* (
            current: FaviconTarget & {
                readonly feedId: number;
                readonly faviconUpdatedAt: number | null;
            },
        ) {
            const selected = yield* selectFavicon(current, { fetch, store });
            const now = yield* Clock.currentTimeMillis;
            const result = yield* query(
                db
                    .update(f)
                    .set({
                        ...selected,
                        faviconUpdatedAt: now,
                        updatedAt: now,
                    })
                    .where(
                        and(
                            eq(f.id, current.feedId),
                            same(f.siteUrl, current.siteUrl),
                            same(f.feedFaviconUrl, current.feedFaviconUrl),
                            same(f.faviconUrl, current.faviconUrl),
                            same(f.faviconUpdatedAt, current.faviconUpdatedAt),
                        ),
                    ),
            );
            if (result.meta.changes === 0) return yield* new FaviconConflict();
            if (result.meta.changes !== 1)
                return yield* new InvariantError({
                    operation: 'favicons.refresh',
                });
            return {
                feedId: current.feedId,
                faviconUrl: selected.faviconUrl,
                faviconAssetHash: selected.faviconAssetHash,
            };
        });

        /** Starts a refresh for up to `limit` subscribed feeds with a stale favicon. */
        const scheduleStale = Effect.fn('favicons.scheduleStale')(function* (
            limit: number,
        ) {
            const rows = yield* query(
                db
                    .select({ feedId: f.id, since: f.faviconUpdatedAt })
                    .from(f)
                    .where(and(yield* stale, subscribed))
                    .orderBy(sql`COALESCE(${f.faviconUpdatedAt}, 0)`, f.id)
                    .limit(Math.max(1, Math.min(MAX_STALE_FAVICONS, limit))),
            );
            if (rows.length === 0) return { stale: 0, started: 0 };
            const { started } = yield* options.start(
                rows.map((target) => ({
                    id: scheduledFaviconId(target),
                    target,
                })),
            );
            return { stale: rows.length, started };
        });

        /**
         * Starts a refresh of the feed's favicon if it is stale and someone
         * subscribes to the feed. Returns whether the favicon was stale.
         */
        const scheduleFeed = Effect.fn('favicons.scheduleFeed')(function* (
            feedId: number,
        ) {
            const [target] = yield* query(
                db
                    .select({ feedId: f.id, since: f.faviconUpdatedAt })
                    .from(f)
                    .where(and(eq(f.id, feedId), yield* stale, subscribed)),
            );
            if (target === undefined) return false;
            yield* options.start([{ id: scheduledFaviconId(target), target }]);
            return true;
        });

        /** Starts a refresh of the feed's favicon now, even a recent one. */
        const refreshNow = Effect.fn('favicons.refreshNow')(function* (feed: {
            readonly feedId: number;
            readonly faviconUpdatedAt: number | null;
        }) {
            const token = yield* generateRandomToken();
            yield* options.start([
                {
                    id: `favicon-manual-${feed.feedId}-${token}`,
                    target: {
                        feedId: feed.feedId,
                        since: feed.faviconUpdatedAt,
                    },
                },
            ]);
        });

        /**
         * Refreshes the target's favicon. Returns `superseded` and stores
         * nothing when the feed's favicon changed since the refresh was
         * planned, or nobody subscribes to the feed anymore.
         */
        const refreshTarget = Effect.fn('favicons.refreshTarget')(function* (
            target: FaviconRefreshTarget,
        ) {
            const [current] = yield* query(
                db
                    .select(faviconFields)
                    .from(f)
                    .where(
                        and(
                            eq(f.id, target.feedId),
                            same(f.faviconUpdatedAt, target.since),
                            subscribed,
                        ),
                    ),
            );
            if (current === undefined) return 'superseded' as const;
            return yield* refresh(current).pipe(
                Effect.as('refreshed' as const),
                Effect.catchTag('FaviconConflict', () =>
                    Effect.succeed('superseded' as const),
                ),
            );
        });

        /**
         * Gives up on a stale favicon after every attempt failed: it counts
         * as checked `FAVICON_STALE_AFTER_MS - FAVICON_RETRY_AFTER_MS` ago, so
         * the cron tries it again after `FAVICON_RETRY_AFTER_MS` instead of on
         * its next run. A recent favicon stays as it is.
         */
        const postpone = Effect.fn('favicons.postpone')(function* (
            target: FaviconRefreshTarget,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const result = yield* query(
                db
                    .update(f)
                    .set({
                        faviconUpdatedAt:
                            now -
                            FAVICON_STALE_AFTER_MS +
                            FAVICON_RETRY_AFTER_MS,
                    })
                    .where(
                        and(
                            eq(f.id, target.feedId),
                            same(f.faviconUpdatedAt, target.since),
                            yield* stale,
                        ),
                    ),
            );
            return result.meta.changes === 1;
        });

        return {
            findOwned,
            scheduleStale,
            scheduleFeed,
            refreshNow,
            refreshTarget,
            postpone,
        };
    });

/** Favicon discovery and storage for feeds. */
export class Favicons extends Context.Service<
    Favicons,
    Effect.Success<ReturnType<typeof make>>
>()('larafeed/Favicons') {
    static readonly layer = (options: Parameters<typeof make>[0]) =>
        Layer.effect(Favicons, make(options));
}
