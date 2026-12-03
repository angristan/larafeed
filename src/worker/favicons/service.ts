import { and, eq, exists, type SQL, sql } from 'drizzle-orm';
import type { SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Clock, Context, Effect, Layer, Schema } from 'effect';

import { Database } from '../db/database';
import { feedSubscriptions, feeds } from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import {
    FaviconAssetCandidateError,
    FaviconAssets,
    normalizeFavicon,
} from './assets';
import { type FaviconTarget, selectFavicon } from './discovery';
import { staleFavicon } from './job-repository';

export const FAVICON_STALE_AFTER_MS = 30 * 24 * 60 * 60_000;

/** The feed's favicon fields changed while the refresh ran. */
export class FaviconConflict extends Schema.TaggedError<FaviconConflict>()(
    'FaviconConflict',
    {},
) {}

const f = feeds;
const fs = feedSubscriptions;

const target = {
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
}) =>
    Effect.gen(function* () {
        const { db, query } = yield* Database;
        const assets = yield* FaviconAssets;
        const fetch = options.fetch ?? globalThis.fetch.bind(globalThis);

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
                    .select(target)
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

        /** Refreshes a subscribed feed's favicon, unless it is recent. */
        const refreshIfStale = Effect.fn('favicons.refreshIfStale')(function* (
            feedId: number,
        ) {
            const now = yield* Clock.currentTimeMillis;
            const [stale] = yield* query(
                db
                    .select(target)
                    .from(f)
                    .where(
                        and(
                            eq(f.id, feedId),
                            staleFavicon(now - FAVICON_STALE_AFTER_MS),
                            exists(
                                db
                                    .select({ one: sql`1` })
                                    .from(fs)
                                    .where(eq(fs.feedId, f.id)),
                            ),
                        ),
                    ),
            );
            return stale === undefined ? null : yield* refresh(stale);
        });

        return { findOwned, refreshIfStale };
    });

/** Favicon discovery and storage for feeds. */
export class Favicons extends Context.Service<
    Favicons,
    Effect.Success<ReturnType<typeof make>>
>()('larafeed/Favicons') {
    static readonly layer = (options: Parameters<typeof make>[0]) =>
        Layer.effect(Favicons, make(options));
}
