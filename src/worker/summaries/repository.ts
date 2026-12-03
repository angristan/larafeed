import type { EntrySummary } from '@shared/schemas/summaries';
import {
    and,
    desc,
    eq,
    isNull,
    notExists,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';

import { Database, insertRow, NULL, value } from '../db/database';
import {
    entries,
    entryContents,
    entryInteractions,
    entrySummaries,
    entrySummaryGenerationLeases,
    feedSubscriptions,
} from '../db/schema';
import { InvariantError, NotFound } from '../errors';
import { SummaryContentChanged, SummaryGenerationInProgress } from './errors';

const e = entries;
const ec = entryContents;
const fs = feedSubscriptions;
const ei = entryInteractions;
const es = entrySummaries;
const lease = entrySummaryGenerationLeases;
const candidate = alias(entrySummaries, 'candidate');

/**
 * The content hash summaries are keyed by. An entry stored without content
 * has no `entry_contents` row and uses 32 zero bytes instead.
 */
const currentHash = sql<unknown>`CASE WHEN ${e.contentStatus} = 'empty' THEN zeroblob(32) ELSE ${ec.contentHash} END`;

export interface SummaryCacheKey {
    readonly model: string;
    readonly promptVersion: string;
}

export interface SummaryLease extends SummaryCacheKey {
    readonly userId: number;
    readonly entryId: number;
    readonly contentHash: Uint8Array;
    readonly leaseToken: number;
}

export const sameBytes = (
    left: Uint8Array | null,
    right: Uint8Array,
): boolean =>
    left !== null &&
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index]);

/** D1 returns a BLOB as an ArrayBuffer or, in some paths, a byte array. */
const toHash = (value: unknown): Uint8Array | null | undefined => {
    if (value === null) return null;
    let bytes: Uint8Array | undefined;
    if (value instanceof ArrayBuffer) {
        bytes = new Uint8Array(value);
    } else if (ArrayBuffer.isView(value)) {
        bytes = new Uint8Array(
            value.buffer,
            value.byteOffset,
            value.byteLength,
        );
    } else if (
        Array.isArray(value) &&
        value.every(
            (byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255,
        )
    ) {
        bytes = Uint8Array.from(value as number[]);
    }
    return bytes?.byteLength === 32 ? Uint8Array.from(bytes) : undefined;
};

const make = Effect.gen(function* () {
    const { db, query } = yield* Database;

    const ownerJoin = (userId: number | Placeholder) =>
        and(eq(fs.feedId, e.feedId), eq(fs.userId, userId));
    const interactionJoin = and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id));
    const keyMatches = (
        table: typeof es | typeof lease,
        key: SummaryCacheKey,
    ) =>
        and(
            eq(table.model, key.model),
            eq(table.promptVersion, key.promptVersion),
        );

    // Built once with placeholders: opening an entry reads its summary, and
    // building the query costs more CPU than running it.
    const findQuery = (summaryJoin: SQL | undefined) =>
        db
            .select({
                entryId: e.id,
                title: e.title,
                url: e.url,
                contentStatus: e.contentStatus,
                contentHtml: sql<
                    string | null
                >`CASE WHEN ${e.contentStatus} = 'stored' THEN ${ec.contentHtml} ELSE NULL END`,
                contentHash: currentHash,
                summaryId: es.id,
                summaryHtml: es.summaryHtml,
                summaryModel: es.model,
                summaryPromptVersion: es.promptVersion,
                summaryCreatedAt: es.createdAt,
            })
            .from(e)
            .innerJoin(fs, ownerJoin(sql.placeholder('userId')))
            .leftJoin(ei, interactionJoin)
            .leftJoin(ec, eq(ec.entryId, e.id))
            .leftJoin(es, summaryJoin)
            .where(
                and(
                    eq(e.id, sql.placeholder('entryId')),
                    isNull(ei.filteredAt),
                ),
            )
            .prepare();
    /** The summary for exactly one model and prompt. */
    const findWithKey = findQuery(
        and(
            eq(es.entryId, e.id),
            eq(es.contentHash, currentHash),
            eq(es.model, sql.placeholder('model')),
            eq(es.promptVersion, sql.placeholder('promptVersion')),
        ),
    );
    /** The latest summary of the current content, whatever its model. */
    const findLatest = findQuery(
        eq(
            es.id,
            db
                .select({ id: candidate.id })
                .from(candidate)
                .where(
                    and(
                        eq(candidate.entryId, e.id),
                        eq(candidate.contentHash, currentHash),
                    ),
                )
                .orderBy(desc(candidate.createdAt), desc(candidate.id))
                .limit(1),
        ),
    );

    const findOwnedEntry = Effect.fn('summaries.entry.find')(function* (
        userId: number,
        entryId: number,
        key?: SummaryCacheKey,
    ) {
        const [row] = yield* query(
            key === undefined
                ? findLatest.all({ userId, entryId })
                : findWithKey.all({ userId, entryId, ...key }),
        );
        if (row === undefined) return yield* new NotFound();

        const invariant = new InvariantError({
            operation: 'summaries.entry.find',
        });
        const contentHash = toHash(row.contentHash);
        const html = row.contentHtml;
        const validContent =
            contentHash !== undefined &&
            (row.contentStatus === 'oversized'
                ? html === null && contentHash === null
                : contentHash !== null &&
                  (html !== null) === (row.contentStatus === 'stored'));
        if (!validContent) return yield* invariant;

        const {
            summaryId: id,
            summaryHtml,
            summaryModel: model,
            summaryPromptVersion: promptVersion,
            summaryCreatedAt: generatedAt,
        } = row;
        const summary: EntrySummary | null =
            id !== null &&
            summaryHtml !== null &&
            model !== null &&
            promptVersion !== null &&
            generatedAt !== null
                ? {
                      id,
                      entryId: row.entryId,
                      html: summaryHtml,
                      model,
                      promptVersion,
                      generatedAt,
                  }
                : null;
        const partialSummary = [
            id,
            summaryHtml,
            model,
            promptVersion,
            generatedAt,
        ].some((field) => field !== null);
        if (summary === null && partialSummary) return yield* invariant;

        return {
            entryId: row.entryId,
            title: row.title,
            url: row.url,
            contentHtml: html,
            contentHash,
            summary,
        };
    });

    /** Fails when a write changed more rows than its keys allow. */
    const atMostOne = (operation: string, changes: number) =>
        changes === 0 || changes === 1
            ? Effect.succeed(changes === 1)
            : Effect.fail(new InvariantError({ operation }));

    return {
        findOwnedEntry,

        /**
         * Takes the generation lease for the entry's current content, unless
         * the summary exists or another request holds an unexpired lease.
         * Returns whether this request holds it.
         */
        claimGeneration: Effect.fn('summaries.generation.claim')(function* (
            input: SummaryLease & {
                readonly now: number;
                readonly expiresAt: number;
            },
        ) {
            const result = yield* query(
                db
                    .insert(lease)
                    .select(
                        db
                            .select(
                                insertRow({
                                    entryId: e.id,
                                    contentHash: currentHash,
                                    model: value(input.model),
                                    promptVersion: value(input.promptVersion),
                                    leaseToken: value(input.leaseToken),
                                    leaseExpiresAt: value(input.expiresAt),
                                    createdAt: value(input.now),
                                    updatedAt: value(input.now),
                                }),
                            )
                            .from(e)
                            .innerJoin(fs, ownerJoin(input.userId))
                            .leftJoin(ec, eq(ec.entryId, e.id))
                            .leftJoin(ei, interactionJoin)
                            .where(
                                and(
                                    eq(e.id, input.entryId),
                                    sql`${currentHash} = ${input.contentHash}`,
                                    isNull(ei.filteredAt),
                                    notExists(
                                        db
                                            .select({ one: sql`1` })
                                            .from(es)
                                            .where(
                                                and(
                                                    eq(es.entryId, e.id),
                                                    eq(
                                                        es.contentHash,
                                                        currentHash,
                                                    ),
                                                    keyMatches(es, input),
                                                ),
                                            ),
                                    ),
                                ),
                            ),
                    )
                    .onConflictDoUpdate({
                        target: [
                            lease.entryId,
                            lease.contentHash,
                            lease.model,
                            lease.promptVersion,
                        ],
                        set: {
                            leaseToken: sql`excluded.lease_token`,
                            leaseExpiresAt: sql`excluded.lease_expires_at`,
                            updatedAt: sql`excluded.updated_at`,
                        },
                        // Only an expired lease is taken over, and never
                        // once the summary exists.
                        setWhere: and(
                            sql`${lease.leaseExpiresAt} <= excluded.created_at`,
                            notExists(
                                db
                                    .select({ one: sql`1` })
                                    .from(es)
                                    .where(
                                        and(
                                            sql`${es.entryId} = excluded.entry_id`,
                                            sql`${es.contentHash} = excluded.content_hash`,
                                            sql`${es.model} = excluded.model`,
                                            sql`${es.promptVersion} = excluded.prompt_version`,
                                        ),
                                    ),
                            ),
                        ),
                    }),
            );
            return yield* atMostOne(
                'summaries.generation.claim',
                result.meta.changes,
            );
        }),

        releaseGeneration: Effect.fn('summaries.generation.release')(function* (
            input: SummaryLease,
        ) {
            const result = yield* query(
                db
                    .delete(lease)
                    .where(
                        and(
                            eq(lease.entryId, input.entryId),
                            eq(lease.contentHash, input.contentHash),
                            keyMatches(lease, input),
                            eq(lease.leaseToken, input.leaseToken),
                        ),
                    ),
            );
            yield* atMostOne(
                'summaries.generation.release',
                result.meta.changes,
            );
        }),

        /**
         * Stores the summary if this request still holds an unexpired lease
         * on unchanged content, then reads back the stored summary.
         */
        saveSummary: Effect.fn('summaries.entry.save')(function* (
            input: SummaryLease & {
                readonly id: number;
                readonly html: string;
                readonly now: number;
            },
        ) {
            const result = yield* query(
                db
                    .insert(es)
                    .select(
                        db
                            .select(
                                insertRow({
                                    id: value(input.id),
                                    entryId: e.id,
                                    requestedByUserId: value(input.userId),
                                    jobId: NULL,
                                    contentHash: currentHash,
                                    model: value(input.model),
                                    promptVersion: value(input.promptVersion),
                                    summaryHtml: value(input.html),
                                    createdAt: value(input.now),
                                    updatedAt: value(input.now),
                                }),
                            )
                            .from(e)
                            .innerJoin(fs, ownerJoin(input.userId))
                            .leftJoin(ec, eq(ec.entryId, e.id))
                            .innerJoin(
                                lease,
                                and(
                                    eq(lease.entryId, e.id),
                                    eq(lease.contentHash, currentHash),
                                    keyMatches(lease, input),
                                    eq(lease.leaseToken, input.leaseToken),
                                    sql`${lease.leaseExpiresAt} > ${input.now}`,
                                ),
                            )
                            .leftJoin(ei, interactionJoin)
                            .where(
                                and(
                                    eq(e.id, input.entryId),
                                    sql`${currentHash} = ${input.contentHash}`,
                                    isNull(ei.filteredAt),
                                ),
                            ),
                    )
                    .onConflictDoNothing({
                        target: [
                            es.entryId,
                            es.contentHash,
                            es.model,
                            es.promptVersion,
                        ],
                    }),
            );
            yield* atMostOne('summaries.entry.save', result.meta.changes);

            const reloaded = yield* findOwnedEntry(
                input.userId,
                input.entryId,
                input,
            );
            if (reloaded.summary !== null) return reloaded.summary;
            return yield* sameBytes(reloaded.contentHash, input.contentHash)
                ? new SummaryGenerationInProgress()
                : new SummaryContentChanged();
        }),
    };
});

export class SummaryRepository extends Context.Service<SummaryRepository>()(
    'larafeed/SummaryRepository',
    { make },
) {
    static readonly layer = Layer.effect(SummaryRepository, make);
}
