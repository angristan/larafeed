import { and, eq, exists, isNull, type Placeholder, sql } from 'drizzle-orm';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Effect } from 'effect';

import { type Db, insertRow, NULL, statement, value } from '../db/database';
import {
    entries,
    entryContents,
    entryIdSequence,
    feedIdSequence,
    feedRefreshes,
    feeds,
} from '../db/schema';
import { InvariantError } from '../errors';
import { MAX_CONTENT_BYTES } from '../feeds/sanitize';
import type { ProcessedRefreshEntry } from '../refresh/types';

/*
 * The writes shared by the two ways a user subscribes to a feed nobody
 * follows yet: the subscribe route and the OPML import. Both insert the
 * feed and its first refresh in one batch, with the feed's entries.
 */

const history = alias(feedRefreshes, 'history');
const one = sql`1`;

/**
 * True when history row `historyId` is the feed's first refresh: written
 * by this batch, without a job. The writes after the feed insert apply only
 * then, so a feed that already existed keeps its entries.
 */
export const isFirstRefresh = (
    db: Db,
    historyId: Placeholder | number,
    feedId: SQLiteColumn,
) =>
    exists(
        db
            .select({ one })
            .from(history)
            .where(
                and(
                    eq(history.id, historyId),
                    eq(history.feedId, feedId),
                    isNull(history.jobId),
                ),
            ),
    );

/**
 * True when each entry write changed rows on the feed's first refresh and
 * none otherwise. D1 counts rows changed by triggers too: an entry insert
 * also advances the ID sequence and the feed's entry count.
 */
export const firstRefreshEntriesApplied = (
    results: readonly D1Result[],
    firstRefresh: boolean,
) =>
    results.every(({ meta: { changes } }) =>
        firstRefresh ? changes >= 1 && changes <= 3 : changes === 0,
    );

/** The columns of a new feed, for an INSERT ... SELECT from feedIdSequence. */
export const newFeedRow = (input: {
    readonly name: string;
    readonly feedUrl: string;
    readonly siteUrl: string | null;
    readonly faviconUrl: string | null;
    readonly etag: string | null;
    readonly lastModified: string | null;
    readonly publisherRefreshIntervalMs?: number | null;
    readonly entryCount: number;
    readonly nextRefreshAt: number;
    readonly now: number;
}) =>
    insertRow({
        id: feedIdSequence.nextId,
        name: value(input.name),
        feedUrl: value(input.feedUrl),
        siteUrl: value(input.siteUrl),
        faviconUrl: value(input.faviconUrl),
        faviconIsDark: NULL,
        faviconUpdatedAt: NULL,
        etag: value(input.etag),
        lastModified: value(input.lastModified),
        isGone: value(0),
        consecutiveFailures: value(0),
        lastAttemptAt: NULL,
        lastSuccessfulRefreshAt: NULL,
        latestEntryAt: NULL,
        nextRefreshAt: value(input.nextRefreshAt),
        lastErrorClass: NULL,
        lastErrorMessage: NULL,
        createdAt: value(input.now),
        updatedAt: value(input.now),
        lastFailedRefreshAt: NULL,
        consecutiveNotFoundFailures: value(0),
        faviconAssetHash: NULL,
        consecutiveUnchangedRefreshes: value(input.entryCount > 0 ? 0 : 1),
        publisherRefreshIntervalMs: value(
            input.publisherRefreshIntervalMs ?? null,
        ),
        entryWindowTruncated: value(0),
        feedFaviconUrl: value(input.faviconUrl),
        movedToUrl: NULL,
        entryCount: value(0),
    });

/**
 * Builds the statements that insert a first refresh's entries and their
 * content: one or two per entry. The SQL is built once, as a feed can have
 * hundreds of entries and building a Drizzle query costs tens of
 * microseconds.
 */
export const makeFirstRefreshEntries = (db: Db) => {
    const p = sql.placeholder;
    const insertEntry = statement(
        db
            .insert(entries)
            .select(
                db
                    .select(
                        insertRow({
                            id: entryIdSequence.nextId,
                            feedId: feeds.id,
                            deduplicationKey: value(p('key')),
                            sourceId: value(p('sourceId')),
                            title: value(p('title')),
                            url: value(p('url')),
                            author: value(p('author')),
                            publishedAt: value(p('publishedAt')),
                            sourceUpdatedAt: value(p('sourceUpdatedAt')),
                            contentStatus: value(p('contentStatus')),
                            createdAt: value(p('now')),
                            updatedAt: value(p('now')),
                            searchIndexedAt: NULL,
                        }),
                    )
                    .from(entryIdSequence)
                    .innerJoin(feeds, eq(feeds.feedUrl, p('feedUrl')))
                    .where(
                        and(
                            eq(entryIdSequence.singleton, 1),
                            isFirstRefresh(db, p('historyId'), feeds.id),
                        ),
                    ),
            )
            .onConflictDoNothing({
                target: [entries.feedId, entries.deduplicationKey],
            }),
    );
    const insertContent = statement(
        db
            .insert(entryContents)
            .select(
                db
                    .select(
                        insertRow({
                            entryId: entries.id,
                            contentHtml: value(p('html')),
                            contentHash: value(p('hash')),
                            encodedSizeBytes: value(p('size')),
                            createdAt: value(p('now')),
                            updatedAt: value(p('now')),
                        }),
                    )
                    .from(entries)
                    .innerJoin(feeds, eq(feeds.id, entries.feedId))
                    .where(
                        and(
                            eq(feeds.feedUrl, p('feedUrl')),
                            eq(entries.deduplicationKey, p('key')),
                            isFirstRefresh(db, p('historyId'), feeds.id),
                        ),
                    ),
            )
            .onConflictDoNothing({ target: entryContents.entryId }),
    );

    /** Fails when an entry's content is over the stored-content limit. */
    return (
        operation: string,
        input: {
            readonly entries: readonly ProcessedRefreshEntry[];
            readonly feedUrl: string;
            readonly historyId: number;
            readonly now: number;
        },
    ) =>
        Effect.gen(function* () {
            const { feedUrl, historyId, now } = input;
            const statements = [];
            for (const entry of input.entries) {
                const key = entry.deduplicationKey;
                statements.push(
                    insertEntry({
                        key,
                        sourceId: entry.sourceId,
                        title: entry.title,
                        url: entry.url,
                        author: entry.author,
                        publishedAt: entry.publishedAt,
                        sourceUpdatedAt: entry.sourceUpdatedAt,
                        contentStatus: entry.content.type,
                        now,
                        feedUrl,
                        historyId,
                    }),
                );
                if (entry.content.type !== 'stored') continue;
                const size = new TextEncoder().encode(
                    entry.content.html,
                ).byteLength;
                if (size > MAX_CONTENT_BYTES) {
                    return yield* new InvariantError({ operation });
                }
                statements.push(
                    insertContent({
                        key,
                        html: entry.content.html,
                        hash: entry.content.hash,
                        size,
                        now,
                        feedUrl,
                        historyId,
                    }),
                );
            }
            return statements;
        });
};
