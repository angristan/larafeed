import {
    and,
    eq,
    exists,
    inArray,
    isNotNull,
    isNull,
    lt,
    lte,
    notExists,
    or,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { alias, type SQLiteColumn } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer, Schema } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import {
    chartDailyRefreshes,
    entries,
    entryContents,
    entryIdSequence,
    entryInteractions,
    feedRefreshes,
    feedSubscriptions,
    feeds,
} from '../db/schema';
import { InvariantError } from '../errors';
import { MAX_PUBLISHER_REFRESH_INTERVAL_MS } from '../feeds/limits';
import { parseStoredFilterRules } from '../subscriptions/filter';
import {
    type CommitRefreshInput,
    DEFAULT_REFRESH_INTERVAL_MS,
    FAILED_REFRESH_BACKOFF_MS,
    GONE_AFTER_NOT_FOUND_REFRESHES,
    MAX_CONTENT_BYTES,
    MAX_DUE_FEEDS,
    MAX_ERROR_CLASS_LENGTH,
    MAX_ERROR_MESSAGE_LENGTH,
    MAX_HISTORY_CLEANUP,
    type RecordRefreshFailureInput,
    type RefreshTarget,
    UNCHANGED_REFRESH_INTERVALS_MS,
} from './types';

const SafeId = Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const SubscriptionFilters = Schema.fromJsonString(
    Schema.Array(
        Schema.Struct({
            userId: SafeId,
            filterRevision: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
            rulesJson: Schema.String,
        }),
    ),
);

/** Decodes JSON the repository wrote itself; a mismatch is a bug. */
const decode =
    <S extends Schema.ConstraintDecoder<unknown>>(
        schema: S,
        operation: string,
    ) =>
    (json: string) =>
        Schema.decodeUnknownEffect(schema)(json).pipe(
            Effect.mapError(() => new InvariantError({ operation })),
        );

const f = feeds;
const e = entries;
const ec = entryContents;
const ei = entryInteractions;
const fr = feedRefreshes;
const fs = feedSubscriptions;
const daily = chartDailyRefreshes;
/** The feed row a statement checks before it writes. */
const guard = alias(feeds, 'guard');
const current = alias(feedSubscriptions, 'current_fs');
const one = sql`1`;

const excluded = (column: string) => sql.raw(`excluded.${column}`);
/**
 * Drizzle drops the table name of the columns at the top level of a select
 * field when the select reads one table. Nesting the SQL keeps them
 * qualified, which a field that reads another table needs.
 */
const qualified = (expression: SQL) => sql`${expression}`;
const differs = (column: string, stored: SQLiteColumn) =>
    sql`${excluded(column)} IS NOT ${stored}`;

const boundedLimit = (limit: number, maximum: number) =>
    Math.max(1, Math.min(maximum, Math.trunc(limit)));
const boundedText = (text: string, maximum: number) =>
    (text.trim() || 'unknown').slice(0, maximum);
const errorFields = (errorClass: string, errorMessage: string) => ({
    lastErrorClass: boundedText(errorClass, MAX_ERROR_CLASS_LENGTH),
    lastErrorMessage: boundedText(errorMessage, MAX_ERROR_MESSAGE_LENGTH),
});
const changes = (result: D1Result) => result.meta.changes;
const hex = (bytes: Uint8Array) =>
    Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0'))
        .join('')
        .toUpperCase();

/**
 * The feed in `table` is still at the slot the refresh was planned for.
 * Every write of a refresh checks it, and the last one moves the slot, so
 * a refresh that runs twice, or loses a race to another one, applies once.
 */
const atSlot = (table: typeof feeds | typeof guard, target: RefreshTarget) =>
    and(eq(table.id, target.feedId), eq(table.nextRefreshAt, target.slot));

/**
 * The next refresh time, never the target's slot: a refresh that left the
 * feed at its slot would apply again if it ran twice.
 */
const offSlot = (target: RefreshTarget, next: SQL | number) =>
    sql`CASE WHEN ${next} = ${target.slot} THEN ${next} + 1 ELSE ${next} END`;

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    /**
     * Adds the history row the previous statement inserted to the daily
     * counters. `changes() = 1` skips it when that insert changed nothing.
     */
    const countDailyRefresh = (historyId: number, successful: boolean) =>
        db
            .insert(daily)
            .select(
                db
                    .select(
                        insertRow({
                            feedId: fr.feedId,
                            dayStart: sql<number>`${fr.refreshedAt} - (${fr.refreshedAt} % 86400000)`,
                            attemptsCount: value(1),
                            successesCount: value(successful ? 1 : 0),
                            failuresCount: value(successful ? 0 : 1),
                            entriesCreatedCount: fr.entriesCreated,
                            createdAt: fr.refreshedAt,
                            updatedAt: fr.refreshedAt,
                        }),
                    )
                    .from(fr)
                    .where(and(eq(fr.id, historyId), sql`changes() = 1`)),
            )
            .onConflictDoUpdate({
                target: [daily.feedId, daily.dayStart],
                set: {
                    attemptsCount: sql`${daily.attemptsCount} + 1`,
                    successesCount: sql`${daily.successesCount} + ${excluded('successes_count')}`,
                    failuresCount: sql`${daily.failuresCount} + ${excluded('failures_count')}`,
                    entriesCreatedCount: sql`${daily.entriesCreatedCount} + ${excluded('entries_created_count')}`,
                    updatedAt: excluded('updated_at'),
                },
            });

    const listDueFeeds = (now: number, limit: number) =>
        query(
            db
                .select({ id: f.id, nextRefreshAt: f.nextRefreshAt })
                .from(f)
                .where(lte(f.nextRefreshAt, now))
                .orderBy(f.nextRefreshAt, f.id)
                .limit(boundedLimit(limit, MAX_DUE_FEEDS)),
        );

    /** The slot of a feed, for a refresh someone asked for now. */
    const currentSlot = (feedId: number) =>
        query(
            db
                .select({
                    slot: f.nextRefreshAt,
                    lastSuccessfulRefreshAt: f.lastSuccessfulRefreshAt,
                })
                .from(f)
                .where(eq(f.id, feedId)),
        ).pipe(Effect.map(([row]) => row ?? null));

    /**
     * Reads what the processor needs, or null when the feed moved past the
     * target's slot: another refresh already ran.
     */
    const loadFeedInput = Effect.fn('refresh.loadFeedInput')(function* (
        target: RefreshTarget,
    ) {
        const filters = db
            .select({
                filters: sql`json_group_array(json_object('userId', ${fs.userId}, 'filterRevision', ${fs.filterRevision}, 'rulesJson', ${fs.filterRulesJson}))`,
            })
            .from(fs)
            .where(and(eq(fs.feedId, f.id), isNotNull(fs.filterRulesJson)));
        const [row] = yield* query(
            db
                .select({
                    feedUrl: f.feedUrl,
                    siteUrl: f.siteUrl,
                    etag: f.etag,
                    lastModified: f.lastModified,
                    filtersJson: sql<string>`COALESCE(${filters}, '[]')`,
                })
                .from(f)
                .where(atSlot(f, target)),
        );
        if (row === undefined) return null;
        const subscriptionFilters = yield* decode(
            SubscriptionFilters,
            'refresh.loadFeedInput',
        )(row.filtersJson);
        return {
            ...target,
            feedUrl: row.feedUrl,
            siteUrl: row.siteUrl,
            etag: row.etag,
            lastModified: row.lastModified,
            subscriptionFilters: subscriptionFilters.map((filter) => ({
                userId: filter.userId,
                filterRevision: filter.filterRevision,
                rules: parseStoredFilterRules(filter.rulesJson),
            })),
        };
    });

    /** Deletes old refresh history, keeping each feed's latest refresh. */
    const cleanupRefreshHistory = (cutoff: number, limit: number) => {
        const old = alias(feedRefreshes, 'old');
        const newer = alias(feedRefreshes, 'newer');
        const hasNewer = exists(
            db
                .select({ one })
                .from(newer)
                .where(
                    and(
                        eq(newer.feedId, old.feedId),
                        or(
                            sql`${newer.refreshedAt} > ${old.refreshedAt}`,
                            and(
                                eq(newer.refreshedAt, old.refreshedAt),
                                sql`${newer.id} > ${old.id}`,
                            ),
                        ),
                    ),
                ),
        );
        return query(
            db.delete(fr).where(
                inArray(
                    fr.id,
                    db
                        .select({ id: old.id })
                        .from(old)
                        .where(and(lt(old.refreshedAt, cutoff), hasNewer))
                        .orderBy(old.refreshedAt, old.id)
                        .limit(boundedLimit(limit, MAX_HISTORY_CLEANUP)),
                ),
            ),
        ).pipe(Effect.map(changes));
    };

    /**
     * Stores a successful refresh in one batch. Every statement checks that
     * the feed is still at the target's slot and that no subscriber changed
     * their filter since the processor read it. If a check fails, a
     * statement changes fewer rows than expected and nothing is stored:
     * the result is `stale`.
     */
    const commitRefresh = Effect.fn('refresh.commit')(function* (
        input: CommitRefreshInput,
    ) {
        const operation = 'refresh.commit';
        const { target, completedAt: now } = input;
        const { feedId } = target;
        const hint = input.publisherRefreshIntervalMs;
        if (
            hint != null &&
            (!Number.isSafeInteger(hint) ||
                hint < 1 ||
                hint > MAX_PUBLISHER_REFRESH_INTERVAL_MS)
        ) {
            return yield* new InvariantError({ operation });
        }

        const snapshot = JSON.stringify(input.subscriptionFilterRevisions);
        const snapshotRows = sql`json_each(${snapshot}) snapshot`;
        const snapshotUser = sql`CAST(json_extract(snapshot.value, '$.userId') AS INTEGER)`;
        const snapshotRevision = sql`CAST(json_extract(snapshot.value, '$.filterRevision') AS INTEGER)`;
        const currentFilter = and(
            eq(current.feedId, feedId),
            isNotNull(current.filterRulesJson),
        );
        const committable = and(
            atSlot(guard, target),
            // Every current filter is in the snapshot...
            notExists(
                db
                    .select({ one })
                    .from(current)
                    .where(
                        and(
                            currentFilter,
                            notExists(
                                db
                                    .select({ one })
                                    .from(snapshotRows)
                                    .where(
                                        and(
                                            eq(snapshotUser, current.userId),
                                            eq(
                                                snapshotRevision,
                                                current.filterRevision,
                                            ),
                                        ),
                                    ),
                            ),
                        ),
                    ),
            ),
            // ...and every snapshot filter is still current.
            notExists(
                db
                    .select({ one })
                    .from(snapshotRows)
                    .where(
                        notExists(
                            db
                                .select({ one })
                                .from(current)
                                .where(
                                    and(
                                        currentFilter,
                                        eq(current.userId, snapshotUser),
                                        eq(
                                            current.filterRevision,
                                            snapshotRevision,
                                        ),
                                    ),
                                ),
                        ),
                    ),
            ),
        );
        const canCommit = exists(
            db.select({ one }).from(guard).where(committable),
        );

        // The statements, each with the change counts that mean its checks
        // passed.
        const statements: BatchItem<'sqlite'>[] = [];
        const expected: ((changed: number) => boolean)[] = [];
        const add = (
            statement: BatchItem<'sqlite'>,
            check: (changed: number) => boolean,
        ) => {
            statements.push(statement);
            expected.push(check);
        };
        const exactlyOne = (changed: number) => changed === 1;
        const atMostOne = (changed: number) => changed <= 1;
        const anyCount = () => true;

        const latestEntryAt = input.entries.reduce<number | null>(
            (latest, entry) => Math.max(latest ?? 0, entry.publishedAt),
            null,
        );
        const sourceChanged = or(
            input.siteUrl === undefined
                ? undefined
                : sql`${f.siteUrl} IS NOT ${input.siteUrl}`,
            input.faviconUrl === undefined
                ? undefined
                : sql`${f.feedFaviconUrl} IS NOT ${input.faviconUrl}`,
        );
        add(
            db
                .update(f)
                .set({
                    name: input.feedName,
                    siteUrl: input.siteUrl,
                    // A new site or icon URL makes the favicon cron look
                    // again.
                    faviconUpdatedAt:
                        sourceChanged === undefined
                            ? undefined
                            : sql`CASE WHEN ${sourceChanged} THEN NULL ELSE ${f.faviconUpdatedAt} END`,
                    feedFaviconUrl: input.faviconUrl,
                    etag: input.etag,
                    lastModified: input.lastModified,
                    publisherRefreshIntervalMs: hint,
                    consecutiveFailures: 0,
                    consecutiveNotFoundFailures: 0,
                    isGone: false,
                    movedToUrl: null,
                    lastAttemptAt: now,
                    lastSuccessfulRefreshAt: now,
                    latestEntryAt:
                        latestEntryAt === null
                            ? undefined
                            : sql`CASE WHEN ${f.latestEntryAt} IS NULL THEN ${latestEntryAt} ELSE MAX(${f.latestEntryAt}, ${latestEntryAt}) END`,
                    lastErrorClass: null,
                    lastErrorMessage: null,
                    updatedAt: now,
                })
                .where(and(eq(f.id, feedId), canCommit)),
            exactlyOne,
        );

        const currentContent = alias(entryContents, 'current_content');
        for (const entry of input.entries) {
            const { content, updateMask: mask } = entry;
            const ofEntry = eq(currentContent.entryId, e.id);
            const contentDiffers =
                content.type === 'stored'
                    ? notExists(
                          db
                              .select({ one })
                              .from(currentContent)
                              .where(
                                  and(
                                      ofEntry,
                                      sql`${currentContent.contentHash} IS ${content.hash}`,
                                  ),
                              ),
                      )
                    : exists(
                          db
                              .select({ one })
                              .from(currentContent)
                              .where(ofEntry),
                      );
            add(
                db
                    .insert(e)
                    .select(
                        db
                            .select(
                                insertRow({
                                    id: entryIdSequence.nextId,
                                    feedId: value(feedId),
                                    deduplicationKey: value(
                                        entry.deduplicationKey,
                                    ),
                                    sourceId: value(entry.sourceId),
                                    title: value(entry.title),
                                    url: value(entry.url),
                                    author: value(entry.author),
                                    publishedAt: value(entry.publishedAt),
                                    sourceUpdatedAt: value(
                                        entry.sourceUpdatedAt,
                                    ),
                                    contentStatus: value(content.type),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                    searchIndexedAt: NULL,
                                }),
                            )
                            .from(entryIdSequence)
                            .where(
                                and(
                                    eq(entryIdSequence.singleton, 1),
                                    canCommit,
                                ),
                            ),
                    )
                    // The mask names the fields the feed provided; the
                    // others keep their stored value.
                    .onConflictDoUpdate({
                        target: [e.feedId, e.deduplicationKey],
                        set: {
                            sourceId: sql`COALESCE(${excluded('source_id')}, ${e.sourceId})`,
                            title: mask.title ? excluded('title') : undefined,
                            url: mask.url ? excluded('url') : undefined,
                            author: mask.author
                                ? excluded('author')
                                : undefined,
                            publishedAt: mask.publishedAt
                                ? excluded('published_at')
                                : undefined,
                            sourceUpdatedAt: mask.sourceUpdatedAt
                                ? excluded('source_updated_at')
                                : undefined,
                            contentStatus: mask.content
                                ? excluded('content_status')
                                : undefined,
                            updatedAt: excluded('updated_at'),
                        },
                        setWhere: or(
                            and(
                                isNotNull(excluded('source_id')),
                                differs('source_id', e.sourceId),
                            ),
                            mask.title ? differs('title', e.title) : undefined,
                            mask.url ? differs('url', e.url) : undefined,
                            mask.author
                                ? differs('author', e.author)
                                : undefined,
                            mask.publishedAt
                                ? differs('published_at', e.publishedAt)
                                : undefined,
                            mask.sourceUpdatedAt
                                ? differs(
                                      'source_updated_at',
                                      e.sourceUpdatedAt,
                                  )
                                : undefined,
                            mask.content
                                ? or(
                                      differs(
                                          'content_status',
                                          e.contentStatus,
                                      ),
                                      contentDiffers,
                                  )
                                : undefined,
                        ),
                    }),
                // D1 counts the rows triggers change too: a new entry also
                // advances the ID sequence and the feed's entry count.
                (changed) => changed <= 3,
            );

            const thisEntry = and(
                eq(e.feedId, feedId),
                eq(e.deduplicationKey, entry.deduplicationKey),
            );
            if (mask.content && content.type === 'stored') {
                const size = new TextEncoder().encode(content.html).byteLength;
                if (size > MAX_CONTENT_BYTES) {
                    return yield* new InvariantError({ operation });
                }
                add(
                    db
                        .insert(ec)
                        .select(
                            db
                                .select(
                                    insertRow({
                                        entryId: e.id,
                                        contentHtml: value(content.html),
                                        contentHash: value(content.hash),
                                        encodedSizeBytes: value(size),
                                        createdAt: value(now),
                                        updatedAt: value(now),
                                    }),
                                )
                                .from(e)
                                .where(and(thisEntry, canCommit)),
                        )
                        .onConflictDoUpdate({
                            target: ec.entryId,
                            set: {
                                contentHtml: excluded('content_html'),
                                contentHash: excluded('content_hash'),
                                encodedSizeBytes:
                                    excluded('encoded_size_bytes'),
                                updatedAt: excluded('updated_at'),
                            },
                            setWhere: or(
                                differs('content_html', ec.contentHtml),
                                differs('content_hash', ec.contentHash),
                                differs(
                                    'encoded_size_bytes',
                                    ec.encodedSizeBytes,
                                ),
                            ),
                        }),
                    atMostOne,
                );
            } else if (mask.content) {
                add(
                    db
                        .delete(ec)
                        .where(
                            and(
                                eq(
                                    ec.entryId,
                                    db
                                        .select({ id: e.id })
                                        .from(e)
                                        .where(thisEntry),
                                ),
                                canCommit,
                            ),
                        ),
                    atMostOne,
                );
            }
        }

        // Each refreshed entry with the users whose filter hides it. The
        // keys travel as hex and unhex() restores the blob, so each key is
        // one (feed_id, deduplication_key) index lookup; hex() on the column
        // would read the feed's whole history.
        const mappings = JSON.stringify(
            input.entries.map((entry) => ({
                deduplicationKey: hex(entry.deduplicationKey),
                filteredUserIds: entry.filteredUserIds,
            })),
        );
        const mappedEntries = sql`json_each(${mappings}) mapping CROSS JOIN ${e} ON ${e.feedId} = ${feedId} AND ${e.deduplicationKey} = unhex(json_extract(mapping.value, '$.deduplicationKey'))`;
        if (input.entries.length > 0) {
            // Repeats the snapshot users as a plain list, so the primary key
            // (user_id, entry_id) finds the rows. Without it, the feed_id and
            // entry_id filters match no index and every interaction is read.
            const ofSnapshotUsers = sql`${ei.userId} IN (SELECT CAST(json_extract(value, '$.userId') AS INTEGER) FROM json_each(${snapshot}))`;
            const ofRefreshedEntries = sql`${ei.entryId} IN (SELECT ${e.id} FROM ${mappedEntries})`;
            const filterUnchanged = sql`EXISTS (SELECT 1 FROM ${snapshotRows} JOIN ${fs} ON ${fs.userId} = ${ei.userId} AND ${fs.feedId} = ${ei.feedId} AND ${fs.filterRevision} = ${snapshotRevision} WHERE ${snapshotUser} = ${ei.userId})`;
            const unfiltered = and(
                eq(ei.feedId, feedId),
                isNotNull(ei.filteredAt),
                ofSnapshotUsers,
                ofRefreshedEntries,
                filterUnchanged,
                canCommit,
            );
            // Entries the filter no longer hides lose their mark; a row with
            // nothing else in it goes.
            add(
                db
                    .delete(ei)
                    .where(
                        and(
                            unfiltered,
                            isNull(ei.readOverride),
                            isNull(ei.starredAt),
                            isNull(ei.archivedAt),
                        ),
                    ),
                anyCount,
            );
            add(
                db
                    .update(ei)
                    .set({ filteredAt: null, updatedAt: now })
                    .where(unfiltered),
                anyCount,
            );
            const user = sql<number>`CAST(users.value AS INTEGER)`;
            add(
                db
                    .insert(ei)
                    .select(
                        db
                            .select(
                                insertRow({
                                    userId: user,
                                    feedId: value(feedId),
                                    // The FROM clause is SQL, so Drizzle
                                    // cannot see that it joins entries.
                                    entryId: qualified(sql<number>`${e.id}`),
                                    readOverride: NULL,
                                    readChangedAt: NULL,
                                    starredAt: NULL,
                                    archivedAt: NULL,
                                    filteredAt: value(now),
                                    createdAt: value(now),
                                    updatedAt: value(now),
                                }),
                            )
                            .from(
                                sql`${mappedEntries} JOIN json_each(mapping.value, '$.filteredUserIds') users JOIN ${snapshotRows} ON ${snapshotUser} = ${user} JOIN ${fs} ON ${fs.userId} = ${user} AND ${fs.feedId} = ${e.feedId} AND ${fs.filterRevision} = ${snapshotRevision}`,
                            )
                            .where(canCommit),
                    )
                    .onConflictDoUpdate({
                        target: [ei.userId, ei.entryId],
                        set: {
                            filteredAt: excluded('filtered_at'),
                            updatedAt: excluded('updated_at'),
                        },
                    }),
                anyCount,
            );
        }

        const refreshedEntries = (created: boolean) =>
            qualified(
                sql<number>`(SELECT COUNT(*) FROM ${mappedEntries} WHERE ${e.createdAt} ${created ? sql`=` : sql`IS NOT`} ${now} AND ${e.updatedAt} = ${now})`,
            );
        add(
            db.insert(fr).select(
                db
                    .select(
                        insertRow({
                            id: value(input.historyId),
                            feedId: value(feedId),
                            jobId: NULL,
                            refreshedAt: value(now),
                            wasSuccessful: value(1),
                            wasNotModified: value(input.notModified ? 1 : 0),
                            httpStatus: value(input.httpStatus),
                            entriesSeen: value(input.entries.length),
                            entriesCreated: refreshedEntries(true),
                            entriesUpdated: refreshedEntries(false),
                            durationMs: value(input.durationMs),
                            errorClass: NULL,
                            errorMessage: NULL,
                            createdAt: value(now),
                        }),
                    )
                    .from(guard)
                    .where(committable),
            ),
            exactlyOne,
        );
        add(countDailyRefresh(input.historyId, true), exactlyOne);

        const createdEntries = exists(
            db
                .select({ one })
                .from(fr)
                .where(
                    and(
                        eq(fr.id, input.historyId),
                        eq(fr.feedId, feedId),
                        sql`${fr.entriesCreated} > 0`,
                    ),
                ),
        );
        const unchanged = f.consecutiveUnchangedRefreshes;
        const [first, second, third, fourth, last] =
            UNCHANGED_REFRESH_INTERVALS_MS;
        // New entries keep the default interval; each unchanged refresh in a
        // row waits longer. The publisher's interval is the minimum.
        const adaptiveInterval = sql`MAX(CASE WHEN ${createdEntries} THEN ${DEFAULT_REFRESH_INTERVAL_MS} WHEN ${unchanged} <= 0 THEN ${first} WHEN ${unchanged} = 1 THEN ${second} WHEN ${unchanged} = 2 THEN ${third} WHEN ${unchanged} = 3 THEN ${fourth} ELSE ${last} END, COALESCE(${f.publisherRefreshIntervalMs}, 0))`;
        // Last: it moves the feed off the slot every statement above checks.
        add(
            db
                .update(f)
                .set({
                    consecutiveUnchangedRefreshes: sql`CASE WHEN ${createdEntries} THEN 0 ELSE MIN(${unchanged} + 1, 5) END`,
                    nextRefreshAt: offSlot(
                        target,
                        input.nextRefreshAt === null
                            ? sql`${now} + ${adaptiveInterval}`
                            : Math.max(now, input.nextRefreshAt),
                    ),
                    updatedAt: sql`MAX(${f.updatedAt}, ${now})`,
                })
                .where(and(eq(f.id, feedId), canCommit)),
            exactlyOne,
        );
        const [head, ...rest] = statements;
        if (head === undefined) return yield* new InvariantError({ operation });
        const results = yield* batch([head, ...rest]);
        const applied = results.every(
            (result, index) => expected[index]?.(changes(result)) === true,
        );
        return applied ? ('committed' as const) : ('stale' as const);
    });

    /**
     * Stores a failed refresh and moves the feed to its next try, with a
     * backoff that grows with each failure in a row. Returns `superseded`
     * and stores nothing when the feed already left the target's slot.
     */
    const recordRefreshFailure = Effect.fn('refresh.recordFailure')(function* (
        input: RecordRefreshFailureInput,
    ) {
        const { target, failedAt: now } = input;
        const errors = errorFields(input.errorClass, input.errorMessage);
        const failures = f.consecutiveFailures;
        const notFound = f.consecutiveNotFoundFailures;
        const backoff = FAILED_REFRESH_BACKOFF_MS.slice(0, -1).map(
            (delay, failuresSoFar) =>
                sql`WHEN ${failures} = ${failuresSoFar} THEN ${delay}`,
        );
        const results = yield* batch([
            db.insert(fr).select(
                db
                    .select(
                        insertRow({
                            id: value(input.historyId),
                            feedId: guard.id,
                            jobId: NULL,
                            refreshedAt: value(now),
                            wasSuccessful: value(0),
                            wasNotModified: value(0),
                            httpStatus: value(input.httpStatus),
                            entriesSeen: value(0),
                            entriesCreated: value(0),
                            entriesUpdated: value(0),
                            durationMs: value(input.durationMs),
                            errorClass: value(errors.lastErrorClass),
                            errorMessage: value(errors.lastErrorMessage),
                            createdAt: value(now),
                        }),
                    )
                    .from(guard)
                    .where(atSlot(guard, target)),
            ),
            countDailyRefresh(input.historyId, false),
            // Last: it moves the feed off the slot the insert checks.
            db
                .update(f)
                .set({
                    consecutiveFailures: sql`${failures} + 1`,
                    consecutiveNotFoundFailures: input.markGone
                        ? sql`${notFound} + 1`
                        : 0,
                    isGone: input.markGone
                        ? sql`${notFound} + 1 >= ${GONE_AFTER_NOT_FOUND_REFRESHES}`
                        : false,
                    movedToUrl: input.movedToUrl,
                    lastAttemptAt: now,
                    lastFailedRefreshAt: now,
                    nextRefreshAt: offSlot(
                        target,
                        sql`MAX(${input.retryAfterAt ?? now}, ${now} + CASE ${sql.join(backoff, sql` `)} ELSE ${FAILED_REFRESH_BACKOFF_MS.at(-1)} END)`,
                    ),
                    ...errors,
                    updatedAt: now,
                })
                .where(atSlot(f, target)),
        ]);
        return results.at(-1) !== undefined &&
            changes(results.at(-1) as D1Result) === 1
            ? ('recorded' as const)
            : ('superseded' as const);
    });

    return {
        listDueFeeds,
        currentSlot,
        loadFeedInput,
        cleanupRefreshHistory,
        commitRefresh,
        recordRefreshFailure,
    };
});

export class RefreshRepository extends Context.Service<RefreshRepository>()(
    'larafeed/RefreshRepository',
    { make },
) {
    static readonly layer = Layer.effect(RefreshRepository, make);
}
