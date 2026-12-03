import { and, eq, isNull, sql } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import { Database } from '../db/database';
import {
    entries,
    entryContents,
    entryInteractions,
    feedSubscriptions,
    feeds,
} from '../db/schema';

const e = entries;
const ei = entryInteractions;
const fs = feedSubscriptions;

const make = Effect.gen(function* () {
    const { db, query } = yield* Database;

    // Built once: every image request runs one of these lookups.
    const feedSourceQuery = db
        .select({ faviconUrl: feeds.faviconUrl })
        .from(fs)
        .innerJoin(feeds, eq(feeds.id, fs.feedId))
        .where(
            and(
                eq(fs.userId, sql.placeholder('userId')),
                eq(fs.feedId, sql.placeholder('feedId')),
            ),
        )
        .limit(1)
        .prepare();
    const articleSourceQuery = db
        .select({ contentHtml: entryContents.contentHtml, entryUrl: e.url })
        .from(e)
        .innerJoin(
            fs,
            and(
                eq(fs.feedId, e.feedId),
                eq(fs.userId, sql.placeholder('userId')),
            ),
        )
        .innerJoin(entryContents, eq(entryContents.entryId, e.id))
        .leftJoin(ei, and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)))
        .where(and(eq(e.id, sql.placeholder('entryId')), isNull(ei.filteredAt)))
        .limit(1)
        .prepare();
    const visibleEntryQuery = db
        .select({ id: e.id })
        .from(e)
        .innerJoin(
            fs,
            and(
                eq(fs.feedId, e.feedId),
                eq(fs.userId, sql.placeholder('userId')),
            ),
        )
        .leftJoin(ei, and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)))
        .where(and(eq(e.id, sql.placeholder('entryId')), isNull(ei.filteredAt)))
        .limit(1)
        .prepare();

    return {
        /** The feed's favicon URL; null unless the user subscribes to it. */
        findOwnedFeedSource: Effect.fn('images.findOwnedFeedSource')(function* (
            userId: number,
            feedId: number,
        ) {
            const row = yield* query(feedSourceQuery.get({ userId, feedId }));
            return row ?? null;
        }),
        /** The entry's content; null unless the user can see the entry. */
        findOwnedArticleSource: Effect.fn('images.findOwnedArticleSource')(
            function* (userId: number, entryId: number) {
                const row = yield* query(
                    articleSourceQuery.get({ userId, entryId }),
                );
                return row ?? null;
            },
        ),
        /** Whether the user follows the entry's feed and did not filter it. */
        isEntryVisible: Effect.fn('images.isEntryVisible')(function* (
            userId: number,
            entryId: number,
        ) {
            const row = yield* query(
                visibleEntryQuery.get({ userId, entryId }),
            );
            return row !== undefined;
        }),
    };
});

/** The image sources a user may load: owned feeds and visible entries. */
export class ImageSources extends Context.Service<ImageSources>()(
    'larafeed/ImageSources',
    { make },
) {
    static readonly layer = Layer.effect(ImageSources, make);
}
