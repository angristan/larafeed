// TEMPORARY: the watermark read-state writes, kept as raw SQL until the read
// model moves to entry_interactions.read_at.

import type {
    ReaderInteractionResponse,
    ReaderReadThroughResponse,
} from '@shared/schemas/reader';
import { Effect, Schema } from 'effect';

import { InvariantError, NotFound, StorageError } from '../errors';
import type { D1, D1OperationError, D1Statement } from '../infrastructure/d1';
import { subscriptionCountsSql } from './counts';
import type { ReaderEntryScope } from './service';

const SafeId = Schema.Int.check(
    Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
);
const Timestamp = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const BooleanInt = Schema.Literals([0, 1]);
const NullableTimestamp = Schema.NullOr(Timestamp);

const InteractionRow = Schema.Struct({
    entry_id: SafeId,
    feed_id: SafeId,
    is_read: BooleanInt,
    read_changed_at: NullableTimestamp,
    starred_at: NullableTimestamp,
    archived_at: NullableTimestamp,
});
const ReadThroughRow = Schema.Struct({
    feed_id: SafeId,
    read_through_entry_id: Schema.NullOr(SafeId),
});
const UTC_DAY_MS = 24 * 60 * 60_000;
const utcDayStart = (timestamp: number): number =>
    Math.floor(timestamp / UTC_DAY_MS) * UTC_DAY_MS;
const TotalRow = Schema.Struct({ total: Count });

const effectiveReadOf = (entry: string, interaction: string) => `CASE
    WHEN ${interaction}.read_override IS NOT NULL THEN ${interaction}.read_override
    WHEN fs.read_through_entry_id IS NOT NULL AND ${entry}.id <= fs.read_through_entry_id THEN 1
    ELSE 0 END`;
const effectiveRead = effectiveReadOf('e', 'ei');
const naturalRead = `CASE
    WHEN fs.read_through_entry_id IS NOT NULL AND e.id <= fs.read_through_entry_id THEN 1
    ELSE 0 END`;
const interactionColumns = `
    e.id AS entry_id, e.feed_id, ${effectiveRead} AS is_read,
    ei.read_changed_at, ei.starred_at, ei.archived_at`;

const invariantError = (operation: string) => new InvariantError({ operation });
const withStorageError = <A, R>(
    _operation: string,
    effect: Effect.Effect<A, D1OperationError, R>,
): Effect.Effect<A, StorageError, R> =>
    effect.pipe(Effect.mapError((cause) => new StorageError({ cause })));
const decode = <S extends Schema.ConstraintDecoder<unknown>>(
    operation: string,
    schema: S,
    value: unknown,
): Effect.Effect<S['Type'], InvariantError> =>
    Effect.try({
        try: () => Schema.decodeUnknownSync(schema)(value),
        catch: () => invariantError(operation),
    });
const decodeRows = <S extends Schema.ConstraintDecoder<unknown>>(
    operation: string,
    schema: S,
    values: readonly unknown[],
): Effect.Effect<readonly S['Type'][], InvariantError> =>
    Effect.forEach(values, (value) => decode(operation, schema, value));
const changes = (
    operation: string,
    result: D1Result<unknown> | undefined,
): Effect.Effect<number, InvariantError> =>
    result !== undefined &&
    typeof result.meta.changes === 'number' &&
    result.meta.changes >= 0
        ? Effect.succeed(result.meta.changes)
        : Effect.fail(invariantError(operation));

const interactionFromRow = (
    row: typeof InteractionRow.Type,
): ReaderInteractionResponse => ({
    entryId: row.entry_id,
    feedId: row.feed_id,
    read: row.is_read === 1,
    readChangedAt: row.read_changed_at,
    starred: row.starred_at !== null,
    starredAt: row.starred_at,
    archived: row.archived_at !== null,
    archivedAt: row.archived_at,
});

const scopeSql = (
    scope: ReaderEntryScope,
    userId: number,
): { readonly clause: string; readonly bindings: readonly number[] } => {
    switch (scope.type) {
        case 'feed':
            return {
                clause: 'fs.user_id = ? AND e.feed_id = ?',
                bindings: [userId, scope.id],
            };
        case 'category':
            return {
                clause: 'fs.user_id = ? AND fs.category_id = ?',
                bindings: [userId, scope.id],
            };
        case 'all':
            return { clause: 'fs.user_id = ?', bindings: [userId] };
    }
};
/** The same scope as `scopeSql`, over `fs` only. */
const subscriptionScopeSql = (
    scope: ReaderEntryScope,
    userId: number,
): { readonly clause: string; readonly bindings: readonly number[] } =>
    scope.type === 'feed'
        ? {
              clause: 'fs.user_id = ? AND fs.feed_id = ?',
              bindings: [userId, scope.id],
          }
        : scopeSql(scope, userId);

const ownedEntry = `
    FROM entries e
    JOIN feed_subscriptions fs ON fs.feed_id = e.feed_id AND fs.user_id = ?
    LEFT JOIN entry_interactions ei ON ei.user_id = fs.user_id AND ei.entry_id = e.id
    WHERE e.id = ? AND ei.filtered_at IS NULL`;
const canonicalInteractionStatement = (
    userId: number,
    entryId: number,
): D1Statement => ({
    sql: `SELECT ${interactionColumns}
        FROM entries e
        JOIN feed_subscriptions fs ON fs.feed_id = e.feed_id AND fs.user_id = ?
        LEFT JOIN entry_interactions ei ON ei.user_id = fs.user_id AND ei.entry_id = e.id
        WHERE e.id = ? AND ei.filtered_at IS NULL`,
    bindings: [userId, entryId],
});
const mutationResult = (
    operation: string,
    results: D1Result<unknown>[],
    mutationIndexes: readonly number[],
    rowIndex: number,
): Effect.Effect<ReaderInteractionResponse, NotFound | InvariantError> =>
    Effect.gen(function* () {
        const mutationChanges = yield* Effect.forEach(
            mutationIndexes,
            (index) => changes(operation, results[index]),
        );
        if (
            mutationChanges.some((count) => count > 1) ||
            mutationChanges.reduce((total, count) => total + count, 0) > 1
        ) {
            return yield* Effect.fail(invariantError(operation));
        }
        const rows = results[rowIndex]?.results ?? [];
        if (rows.length === 0) return yield* Effect.fail(new NotFound());
        if (rows.length !== 1)
            return yield* Effect.fail(invariantError(operation));
        return interactionFromRow(
            yield* decode(operation, InteractionRow, rows[0]),
        );
    });

/** The statements of one read-state change; the last one reads the result. */
const readStatements = (
    userId: number,
    entryId: number,
    desired: boolean,
    now: number,
): D1Statement[] => {
    const desiredInt = desired ? 1 : 0;
    const targetCte = `WITH target AS (
    SELECT CASE WHEN ? = ${naturalRead} THEN NULL ELSE ? END AS expected_override
    ${ownedEntry})`;
    const targetBindings = [desiredInt, desiredInt, userId, entryId];
    const dayStart = utcDayStart(now);
    return [
        {
            sql: `INSERT INTO chart_daily_activity (
                user_id, feed_id, day_start, marked_read_count,
                marked_unread_count, saved_count, unsaved_count,
                created_at, updated_at
            )
            SELECT ?, e.feed_id, ?, ?, ?, 0, 0, ?, ? ${ownedEntry}
              AND ${effectiveRead} <> ?
            ON CONFLICT(user_id, feed_id, day_start) DO UPDATE SET
                marked_read_count = marked_read_count + excluded.marked_read_count,
                marked_unread_count = marked_unread_count + excluded.marked_unread_count,
                updated_at = excluded.updated_at`,
            bindings: [
                userId,
                dayStart,
                desired ? 1 : 0,
                desired ? 0 : 1,
                now,
                now,
                userId,
                entryId,
                desiredInt,
            ],
        },
        {
            sql: `${targetCte}
        DELETE FROM entry_interactions
        WHERE user_id = ? AND entry_id = ? AND read_override IS NOT NULL
            AND starred_at IS NULL AND archived_at IS NULL AND filtered_at IS NULL
            AND EXISTS (SELECT 1 FROM target WHERE expected_override IS NULL)`,
            bindings: [...targetBindings, userId, entryId],
        },
        {
            sql: `${targetCte}
        UPDATE entry_interactions
        SET read_override = (SELECT expected_override FROM target),
            read_changed_at = CASE WHEN (SELECT expected_override FROM target) IS NULL THEN NULL ELSE ? END,
            updated_at = ?
        WHERE user_id = ? AND entry_id = ? AND EXISTS (SELECT 1 FROM target)
            AND read_override IS NOT (SELECT expected_override FROM target)`,
            bindings: [...targetBindings, now, now, userId, entryId],
        },
        {
            sql: `INSERT INTO entry_interactions (
            user_id, feed_id, entry_id, read_override, read_changed_at, created_at, updated_at)
        SELECT ?, e.feed_id, e.id, ?, ?, ?, ?
        FROM entries e
        JOIN feed_subscriptions fs ON fs.feed_id = e.feed_id AND fs.user_id = ?
        LEFT JOIN entry_interactions ei ON ei.user_id = fs.user_id AND ei.entry_id = e.id
        WHERE e.id = ? AND ei.filtered_at IS NULL AND ? <> ${naturalRead}
        ON CONFLICT(user_id, entry_id) DO NOTHING`,
            bindings: [
                userId,
                desiredInt,
                now,
                now,
                now,
                userId,
                entryId,
                desiredInt,
            ],
        },
        canonicalInteractionStatement(userId, entryId),
    ];
};

const readOutcome = (
    operation: string,
    results: D1Result<unknown>[],
): Effect.Effect<ReaderInteractionResponse, NotFound | InvariantError> =>
    Effect.gen(function* () {
        const activityChanges = yield* changes(operation, results[0]);
        if (activityChanges > 1)
            return yield* Effect.fail(invariantError(operation));
        return yield* mutationResult(operation, results, [1, 2, 3], 4);
    });

interface EntryChange {
    readonly statements: D1Statement[];
    readonly outcome: (
        operation: string,
        results: D1Result<unknown>[],
    ) => Effect.Effect<ReaderInteractionResponse, NotFound | InvariantError>;
}

// Entry IDs per D1 batch for bulk changes. Each statement carries the IDs
// as one JSON array, and D1 limits a statement to 100 KB.
const BULK_ENTRIES_PER_BATCH = 500;

/** The visible entries among a JSON array of IDs; binds user, IDs. */
const ownedEntries = `
    FROM entries e
    JOIN feed_subscriptions fs ON fs.feed_id = e.feed_id AND fs.user_id = ?
    LEFT JOIN entry_interactions ei ON ei.user_id = fs.user_id AND ei.entry_id = e.id
    WHERE e.id IN (SELECT value FROM json_each(?)) AND ei.filtered_at IS NULL`;
const interactionRowsIn = `user_id = ? AND entry_id IN (SELECT value FROM json_each(?))
    AND filtered_at IS NULL`;
// What the watermark alone says about an interaction row's entry.
const rowNaturalRead = `(SELECT CASE
        WHEN fs.read_through_entry_id IS NOT NULL
            AND entry_interactions.entry_id <= fs.read_through_entry_id THEN 1
        ELSE 0 END
    FROM feed_subscriptions fs
    WHERE fs.user_id = entry_interactions.user_id
      AND fs.feed_id = entry_interactions.feed_id)`;

/**
 * The set-based form of `readStatements`: the same activity counts,
 * override cleanup, and new overrides, for a JSON array of entry IDs.
 */
const readManyStatements = (
    userId: number,
    ids: string,
    desired: boolean,
    now: number,
): D1Statement[] => {
    const desiredInt = desired ? 1 : 0;
    const expectedOverride = `CASE WHEN ${rowNaturalRead} = ? THEN NULL ELSE ? END`;
    return [
        {
            sql: `INSERT INTO chart_daily_activity (
                user_id, feed_id, day_start, marked_read_count,
                marked_unread_count, saved_count, unsaved_count,
                created_at, updated_at
            )
            SELECT ?, e.feed_id, ?, COUNT(*) * ?, COUNT(*) * ?, 0, 0, ?, ?
            ${ownedEntries} AND ${effectiveRead} <> ?
            GROUP BY e.feed_id
            ON CONFLICT(user_id, feed_id, day_start) DO UPDATE SET
                marked_read_count = marked_read_count + excluded.marked_read_count,
                marked_unread_count = marked_unread_count + excluded.marked_unread_count,
                updated_at = excluded.updated_at`,
            bindings: [
                userId,
                utcDayStart(now),
                desiredInt,
                1 - desiredInt,
                now,
                now,
                userId,
                ids,
                desiredInt,
            ],
        },
        {
            sql: `DELETE FROM entry_interactions
            WHERE ${interactionRowsIn} AND read_override IS NOT NULL
                AND starred_at IS NULL AND archived_at IS NULL
                AND ${rowNaturalRead} = ?`,
            bindings: [userId, ids, desiredInt],
        },
        {
            sql: `UPDATE entry_interactions
            SET read_override = ${expectedOverride},
                read_changed_at = CASE WHEN ${rowNaturalRead} = ? THEN NULL ELSE ? END,
                updated_at = ?
            WHERE ${interactionRowsIn}
                AND read_override IS NOT (${expectedOverride})`,
            bindings: [
                desiredInt,
                desiredInt,
                desiredInt,
                now,
                now,
                userId,
                ids,
                desiredInt,
                desiredInt,
            ],
        },
        {
            sql: `INSERT INTO entry_interactions (
                user_id, feed_id, entry_id, read_override, read_changed_at,
                created_at, updated_at)
            SELECT ?, e.feed_id, e.id, ?, ?, ?, ? ${ownedEntries}
                AND ? <> ${naturalRead}
            ON CONFLICT(user_id, entry_id) DO NOTHING`,
            bindings: [
                userId,
                desiredInt,
                now,
                now,
                now,
                userId,
                ids,
                desiredInt,
            ],
        },
    ];
};

/** The set-based form of `timestampChange`. */
const timestampManyStatements = (
    input: Omit<TimestampStateInput, 'operation' | 'entryId'>,
    ids: string,
): D1Statement[] => {
    const { userId, now, column, otherColumn } = input;
    const activity: D1Statement[] =
        input.activity === 'saved'
            ? [
                  {
                      sql: `INSERT INTO chart_daily_activity (
                          user_id, feed_id, day_start, marked_read_count,
                          marked_unread_count, saved_count, unsaved_count,
                          created_at, updated_at
                      )
                      SELECT ?, e.feed_id, ?, 0, 0, COUNT(*) * ?, COUNT(*) * ?, ?, ?
                      ${ownedEntries} AND (ei.starred_at IS NULL) = ?
                      GROUP BY e.feed_id
                      ON CONFLICT(user_id, feed_id, day_start) DO UPDATE SET
                          saved_count = saved_count + excluded.saved_count,
                          unsaved_count = unsaved_count + excluded.unsaved_count,
                          updated_at = excluded.updated_at`,
                      bindings: [
                          userId,
                          utcDayStart(now),
                          input.desired ? 1 : 0,
                          input.desired ? 0 : 1,
                          now,
                          now,
                          userId,
                          ids,
                          input.desired ? 1 : 0,
                      ],
                  },
              ]
            : [];
    const state: D1Statement[] = input.desired
        ? [
              {
                  sql: `INSERT INTO entry_interactions (
                      user_id, feed_id, entry_id, ${column}, created_at, updated_at)
                  SELECT ?, e.feed_id, e.id, ?, ?, ? ${ownedEntries}
                  ON CONFLICT(user_id, entry_id) DO UPDATE SET
                      ${column} = excluded.${column}, updated_at = excluded.updated_at
                  WHERE entry_interactions.${column} IS NULL
                      AND entry_interactions.filtered_at IS NULL`,
                  bindings: [userId, now, now, now, userId, ids],
              },
          ]
        : [
              {
                  sql: `DELETE FROM entry_interactions
                  WHERE ${interactionRowsIn} AND ${column} IS NOT NULL
                      AND read_override IS NULL AND ${otherColumn} IS NULL`,
                  bindings: [userId, ids],
              },
              {
                  sql: `UPDATE entry_interactions SET ${column} = NULL, updated_at = ?
                  WHERE ${interactionRowsIn} AND ${column} IS NOT NULL`,
                  bindings: [now, userId, ids],
              },
          ];
    return [...activity, ...state];
};

/**
 * Applies one set-based change to many entries, a chunk of IDs per D1
 * batch. Entries the user cannot see are skipped. Returns how many were
 * found.
 */
const applyToEntries = (
    d1: D1,
    operation: string,
    userId: number,
    entryIds: readonly number[],
    statements: (ids: string) => D1Statement[],
): Effect.Effect<number, StorageError | InvariantError> =>
    Effect.gen(function* () {
        const unique = [...new Set(entryIds)];
        let found = 0;
        for (
            let start = 0;
            start < unique.length;
            start += BULK_ENTRIES_PER_BATCH
        ) {
            const ids = JSON.stringify(
                unique.slice(start, start + BULK_ENTRIES_PER_BATCH),
            );
            const results = yield* withStorageError(
                operation,
                d1.batch([
                    ...statements(ids),
                    {
                        sql: `SELECT COUNT(*) AS total ${ownedEntries}`,
                        bindings: [userId, ids],
                    },
                ]),
            );
            const rows = results.at(-1)?.results ?? [];
            if (rows.length !== 1)
                return yield* Effect.fail(invariantError(operation));
            found += (yield* decode(operation, TotalRow, rows[0])).total;
        }
        return found;
    });

export const makeLegacyWrites = (d1: D1) => ({
    setRead: (userId: number, entryId: number, desired: boolean, now: number) =>
        Effect.gen(function* () {
            const operation = 'reader.entry.read.set';
            const results = yield* withStorageError(
                operation,
                d1.batch(readStatements(userId, entryId, desired, now)),
            );
            return yield* readOutcome(operation, results);
        }),

    setReadMany: (
        userId: number,
        entryIds: readonly number[],
        desired: boolean,
        now: number,
    ) =>
        applyToEntries(d1, 'reader.entries.read.set', userId, entryIds, (ids) =>
            readManyStatements(userId, ids, desired, now),
        ),

    setStarred: (
        userId: number,
        entryId: number,
        desired: boolean,
        now: number,
    ) =>
        setTimestampState(d1, {
            operation: 'reader.entry.star.set',
            userId,
            entryId,
            desired,
            now,
            column: 'starred_at',
            otherColumn: 'archived_at',
            activity: 'saved',
        }),

    setStarredMany: (
        userId: number,
        entryIds: readonly number[],
        desired: boolean,
        now: number,
    ) =>
        applyToEntries(d1, 'reader.entries.star.set', userId, entryIds, (ids) =>
            timestampManyStatements(
                {
                    userId,
                    desired,
                    now,
                    column: 'starred_at',
                    otherColumn: 'archived_at',
                    activity: 'saved',
                },
                ids,
            ),
        ),

    setArchivedMany: (
        userId: number,
        entryIds: readonly number[],
        desired: boolean,
        now: number,
    ) =>
        applyToEntries(
            d1,
            'reader.entries.archive.set',
            userId,
            entryIds,
            (ids) =>
                timestampManyStatements(
                    {
                        userId,
                        desired,
                        now,
                        column: 'archived_at',
                        otherColumn: 'starred_at',
                    },
                    ids,
                ),
        ),

    setArchived: (
        userId: number,
        entryId: number,
        desired: boolean,
        now: number,
    ) =>
        setTimestampState(d1, {
            operation: 'reader.entry.archive.set',
            userId,
            entryId,
            desired,
            now,
            column: 'archived_at',
            otherColumn: 'starred_at',
        }),

    advanceReadThrough: (userId: number, feedId: number, now: number) =>
        Effect.gen(function* () {
            const operation = 'reader.subscription.readThrough.advance';
            const { results, rows } = yield* readThroughScope(
                d1,
                operation,
                userId,
                { type: 'feed', id: feedId },
                now,
            );
            const activityChanges = yield* changes(operation, results[0]);
            const subscriptionChanges = yield* changes(operation, results[1]);
            if (activityChanges > 1 || subscriptionChanges > 1)
                return yield* Effect.fail(invariantError(operation));
            const row = rows[0];
            if (row === undefined) return yield* Effect.fail(new NotFound());
            if (rows.length !== 1)
                return yield* Effect.fail(invariantError(operation));
            return row;
        }),

    advanceReadThroughScope: (
        userId: number,
        scope: ReaderEntryScope,
        now: number,
    ) =>
        readThroughScope(
            d1,
            'reader.subscriptions.readThrough.advance',
            userId,
            scope,
            now,
        ).pipe(Effect.map(({ rows }) => rows)),
});

/**
 * Marks every entry of the scope's subscriptions as read: each watermark
 * moves to its feed's newest entry, and read overrides at or below it are
 * dropped. One batch of set-based statements covers the whole scope.
 */
const readThroughScope = (
    d1: D1,
    operation: string,
    userId: number,
    scope: ReaderEntryScope,
    now: number,
): Effect.Effect<
    {
        readonly results: D1Result<unknown>[];
        readonly rows: readonly ReaderReadThroughResponse[];
    },
    StorageError | InvariantError
> =>
    Effect.gen(function* () {
        const owned = subscriptionScopeSql(scope, userId);
        const newestEntry =
            '(SELECT MAX(id) FROM entries WHERE feed_id = fs.feed_id)';
        const watermarkOf = `(SELECT fs.read_through_entry_id
            FROM feed_subscriptions fs
            WHERE fs.user_id = entry_interactions.user_id
              AND fs.feed_id = entry_interactions.feed_id)`;
        const scopedInteractions = `user_id = ? AND feed_id IN (
            SELECT fs.feed_id FROM feed_subscriptions fs WHERE ${owned.clause})
            AND read_override IS NOT NULL AND entry_id <= ${watermarkOf}`;
        const results = yield* withStorageError(
            operation,
            d1.batch([
                {
                    // Every unread entry is about to be marked read.
                    sql: `INSERT INTO chart_daily_activity (
                            user_id, feed_id, day_start, marked_read_count,
                            marked_unread_count, saved_count, unsaved_count,
                            created_at, updated_at
                        )
                        SELECT ?, counts.feed_id, ?, counts.unread_count, 0, 0, 0, ?, ?
                        FROM (${subscriptionCountsSql(owned.clause)}) counts
                        WHERE counts.unread_count > 0
                        ON CONFLICT(user_id, feed_id, day_start) DO UPDATE SET
                            marked_read_count = marked_read_count + excluded.marked_read_count,
                            updated_at = excluded.updated_at`,
                    bindings: [
                        userId,
                        utcDayStart(now),
                        now,
                        now,
                        ...owned.bindings,
                    ],
                },
                {
                    // Every entry is at or below the newest one, so the
                    // feed's entry count is the new read_through_count.
                    sql: `UPDATE feed_subscriptions AS fs
                        SET read_through_entry_id = ${newestEntry},
                            read_through_count = (
                                SELECT entry_count FROM feeds WHERE id = fs.feed_id),
                            updated_at = ?
                        WHERE ${owned.clause}
                            AND ${newestEntry} IS NOT NULL
                            AND (fs.read_through_entry_id IS NULL
                                OR fs.read_through_entry_id < ${newestEntry})`,
                    bindings: [now, ...owned.bindings],
                },
                {
                    sql: `DELETE FROM entry_interactions
                        WHERE ${scopedInteractions}
                            AND starred_at IS NULL AND archived_at IS NULL
                            AND filtered_at IS NULL`,
                    bindings: [userId, ...owned.bindings],
                },
                {
                    sql: `UPDATE entry_interactions
                        SET read_override = NULL, read_changed_at = NULL, updated_at = ?
                        WHERE ${scopedInteractions}`,
                    bindings: [now, userId, ...owned.bindings],
                },
                {
                    sql: `SELECT fs.feed_id, fs.read_through_entry_id
                        FROM feed_subscriptions fs
                        WHERE ${owned.clause}
                        ORDER BY fs.feed_id`,
                    bindings: owned.bindings,
                },
            ]),
        );
        if (results.length !== 5)
            return yield* Effect.fail(invariantError(operation));
        const rows = yield* decodeRows(
            operation,
            ReadThroughRow,
            results[4]?.results ?? [],
        );
        return {
            results,
            rows: rows.map((row) => ({
                feedId: row.feed_id,
                readThroughEntryId: row.read_through_entry_id,
            })),
        };
    });

interface TimestampStateInput {
    readonly operation: string;
    readonly userId: number;
    readonly entryId: number;
    readonly desired: boolean;
    readonly now: number;
    readonly column: 'starred_at' | 'archived_at';
    readonly otherColumn: 'starred_at' | 'archived_at';
    readonly activity?: 'saved';
}

/** The statements of one starred or archived change, and how to read them. */
const timestampChange = (input: TimestampStateInput): EntryChange => {
    const stateStatements: D1Statement[] = input.desired
        ? [
              {
                  sql: `INSERT INTO entry_interactions (
                      user_id, feed_id, entry_id, ${input.column}, created_at, updated_at)
                  SELECT ?, e.feed_id, e.id, ?, ?, ? ${ownedEntry}
                  ON CONFLICT(user_id, entry_id) DO UPDATE SET
                      ${input.column} = excluded.${input.column}, updated_at = excluded.updated_at
                  WHERE entry_interactions.${input.column} IS NULL
                      AND entry_interactions.filtered_at IS NULL`,
                  bindings: [
                      input.userId,
                      input.now,
                      input.now,
                      input.now,
                      input.userId,
                      input.entryId,
                  ],
              },
          ]
        : [
              {
                  sql: `DELETE FROM entry_interactions
                      WHERE user_id = ? AND entry_id = ? AND ${input.column} IS NOT NULL
                          AND read_override IS NULL AND ${input.otherColumn} IS NULL AND filtered_at IS NULL
                          AND EXISTS (SELECT 1 ${ownedEntry})`,
                  bindings: [
                      input.userId,
                      input.entryId,
                      input.userId,
                      input.entryId,
                  ],
              },
              {
                  sql: `UPDATE entry_interactions SET ${input.column} = NULL, updated_at = ?
                      WHERE user_id = ? AND entry_id = ? AND ${input.column} IS NOT NULL
                          AND EXISTS (SELECT 1 ${ownedEntry})`,
                  bindings: [
                      input.now,
                      input.userId,
                      input.entryId,
                      input.userId,
                      input.entryId,
                  ],
              },
          ];
    const activityStatements: D1Statement[] =
        input.activity === 'saved'
            ? [
                  {
                      sql: `INSERT INTO chart_daily_activity (
                          user_id, feed_id, day_start, marked_read_count,
                          marked_unread_count, saved_count, unsaved_count,
                          created_at, updated_at
                      )
                      SELECT ?, e.feed_id, ?, 0, 0, ?, ?, ?, ? ${ownedEntry}
                        AND (ei.starred_at IS NULL) = ?
                      ON CONFLICT(user_id, feed_id, day_start) DO UPDATE SET
                          saved_count = saved_count + excluded.saved_count,
                          unsaved_count = unsaved_count + excluded.unsaved_count,
                          updated_at = excluded.updated_at`,
                      bindings: [
                          input.userId,
                          utcDayStart(input.now),
                          input.desired ? 1 : 0,
                          input.desired ? 0 : 1,
                          input.now,
                          input.now,
                          input.userId,
                          input.entryId,
                          input.desired ? 1 : 0,
                      ],
                  },
              ]
            : [];
    const statements = [
        ...activityStatements,
        ...stateStatements,
        canonicalInteractionStatement(input.userId, input.entryId),
    ];
    const stateOffset = activityStatements.length;
    return {
        statements,
        outcome: (operation, results) =>
            Effect.gen(function* () {
                if (activityStatements.length === 1) {
                    const activityChanges = yield* changes(
                        operation,
                        results[0],
                    );
                    if (activityChanges > 1)
                        return yield* Effect.fail(invariantError(operation));
                }
                return yield* mutationResult(
                    operation,
                    results,
                    stateStatements.map((_, index) => stateOffset + index),
                    statements.length - 1,
                );
            }),
    };
};

const setTimestampState = (
    d1: D1,
    input: TimestampStateInput,
): Effect.Effect<
    ReaderInteractionResponse,
    NotFound | StorageError | InvariantError
> =>
    Effect.gen(function* () {
        const change = timestampChange(input);
        const results = yield* withStorageError(
            input.operation,
            d1.batch(change.statements),
        );
        return yield* change.outcome(input.operation, results);
    });
