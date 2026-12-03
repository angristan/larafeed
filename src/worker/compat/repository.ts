import {
    and,
    desc,
    eq,
    gt,
    gte,
    isNotNull,
    isNull,
    lt,
    lte,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import { alias } from 'drizzle-orm/sqlite-core';
import { Context, Effect, Layer } from 'effect';

import { Database, inIds } from '../db/database';
import {
    entries,
    entryContents,
    entryInteractions,
    feedSubscriptions,
    feeds,
    subscriptionCategories,
    users,
} from '../db/schema';
import { InvariantError } from '../errors';
import { effectiveRead, subscriptionCounts } from '../reader/service';

export const MAX_COMPAT_CATEGORIES = 500;
export const MAX_COMPAT_SUBSCRIPTIONS = 2_000;
export const MAX_COMPAT_ITEM_IDS = 10_000;
// NetNewsWire requests item contents in batches of 150 IDs.
export const MAX_GOOGLE_CONTENT_ITEMS = 150;
export const MAX_FEVER_ITEMS = 50;

export type CompatibilityItemIdFilter = 'all' | 'unread' | 'starred';

/** Bounds on ingestion time in epoch milliseconds: inclusive `from`, exclusive `to`. */
export interface CompatibilityItemIdBounds {
    readonly createdFrom?: number;
    readonly createdBefore?: number;
}

export interface FeverItemCursor {
    readonly sinceId?: number;
    readonly maxId?: number;
}

const c = subscriptionCategories;
const e = entries;
const ec = entryContents;
const ei = entryInteractions;
const f = feeds;
const fs = feedSubscriptions;
const ue = alias(entries, 'ue');
const uei = alias(entryInteractions, 'uei');
const ufs = alias(feedSubscriptions, 'ufs');

const entryFields = {
    id: e.id,
    feedId: e.feedId,
    title: e.title,
    url: e.url,
    author: e.author,
    publishedAt: e.publishedAt,
    updatedAt: e.updatedAt,
    feedName: f.name,
    customFeedName: fs.customFeedName,
    contentHtml: ec.contentHtml,
    isRead: effectiveRead,
    starredAt: ei.starredAt,
};
// entry_contents is left-joined: an entry may have no stored content.
type EntryRow = Omit<SelectResultFields<typeof entryFields>, 'contentHtml'> & {
    readonly contentHtml: string | null;
};

const toEntry = (row: EntryRow) => ({
    id: row.id,
    feedId: row.feedId,
    title: row.title,
    url: row.url ?? '',
    author: row.author ?? '',
    publishedAt: row.publishedAt,
    updatedAt: row.updatedAt,
    feedName: row.customFeedName ?? row.feedName,
    contentHtml: row.contentHtml ?? '',
    read: row.isRead === 1,
    starredAt: row.starredAt,
});
export type CompatibilityEntry = ReturnType<typeof toEntry>;

const createdWithin = (
    entry: typeof e | typeof ue,
    bounds: CompatibilityItemIdBounds,
) =>
    and(
        bounds.createdFrom === undefined
            ? undefined
            : gte(entry.createdAt, bounds.createdFrom),
        bounds.createdBefore === undefined
            ? undefined
            : lt(entry.createdAt, bounds.createdBefore),
    );

const make = Effect.gen(function* () {
    const { db, query, batch } = yield* Database;

    /**
     * The newest visible entry IDs. Each filter starts from the rows that
     * can match instead of every entry: the newest entries for `all`, the
     * starred interactions for `starred`, and for `unread` the entries above
     * each read-through watermark plus the explicit unread overrides below
     * it.
     */
    const itemIds = (
        userId: number,
        filter: CompatibilityItemIdFilter,
        limit: number,
        bounds: CompatibilityItemIdBounds,
    ) => {
        switch (filter) {
            case 'all':
                // CROSS JOIN keeps entries the outer loop, so the query walks
                // the newest IDs and stops at the limit.
                return db
                    .select({ id: e.id })
                    .from(e)
                    .crossJoin(fs)
                    .leftJoin(
                        ei,
                        and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                    )
                    .where(
                        and(
                            eq(fs.feedId, e.feedId),
                            eq(fs.userId, userId),
                            isNull(ei.filteredAt),
                            createdWithin(e, bounds),
                        ),
                    )
                    .orderBy(desc(e.id))
                    .limit(limit);
            case 'starred':
                return db
                    .select({ id: e.id })
                    .from(ei)
                    .innerJoin(
                        fs,
                        and(eq(fs.userId, ei.userId), eq(fs.feedId, ei.feedId)),
                    )
                    .innerJoin(e, eq(e.id, ei.entryId))
                    .where(
                        and(
                            eq(ei.userId, userId),
                            isNotNull(ei.starredAt),
                            isNull(ei.filteredAt),
                            createdWithin(e, bounds),
                        ),
                    )
                    .orderBy(desc(e.id))
                    .limit(limit);
            case 'unread': {
                const watermark = sql`COALESCE(${ufs.readThroughEntryId}, 0)`;
                const unread = db
                    .select({ id: ue.id })
                    .from(ufs)
                    .innerJoin(
                        ue,
                        and(eq(ue.feedId, ufs.feedId), gt(ue.id, watermark)),
                    )
                    .leftJoin(
                        uei,
                        and(eq(uei.userId, ufs.userId), eq(uei.entryId, ue.id)),
                    )
                    .where(
                        and(
                            eq(ufs.userId, userId),
                            isNull(uei.filteredAt),
                            sql`COALESCE(${uei.readOverride}, 0) = 0`,
                            createdWithin(ue, bounds),
                        ),
                    )
                    .unionAll(
                        db
                            .select({ id: ue.id })
                            .from(uei)
                            .innerJoin(
                                ufs,
                                and(
                                    eq(ufs.userId, uei.userId),
                                    eq(ufs.feedId, uei.feedId),
                                ),
                            )
                            .innerJoin(ue, eq(ue.id, uei.entryId))
                            .where(
                                and(
                                    eq(uei.userId, userId),
                                    eq(uei.readOverride, 0),
                                    isNull(uei.filteredAt),
                                    lte(uei.entryId, watermark),
                                    createdWithin(ue, bounds),
                                ),
                            ),
                    )
                    .as('unread');
                return db
                    .select({ id: unread.id })
                    .from(unread)
                    .orderBy(desc(unread.id))
                    .limit(limit);
            }
        }
    };

    return {
        getProfile: Effect.fn('compat.profile.get')(function* (userId: number) {
            const [profile] = yield* query(
                db
                    .select({
                        id: users.id,
                        username: users.username,
                        email: users.email,
                        displayName: users.displayName,
                    })
                    .from(users)
                    .where(and(eq(users.id, userId), isNull(users.disabledAt))),
            );
            if (profile === undefined) {
                return yield* new InvariantError({
                    operation: 'compat.profile.get',
                });
            }
            return profile;
        }),

        listCategories: Effect.fn('compat.categories.list')(function* (
            userId: number,
        ) {
            return yield* query(
                db
                    .select({ id: c.id, name: c.name })
                    .from(c)
                    .where(eq(c.userId, userId))
                    .orderBy(sql`${c.name} COLLATE NOCASE`, c.id)
                    .limit(MAX_COMPAT_CATEGORIES),
            );
        }),

        listSubscriptions: Effect.fn('compat.subscriptions.list')(function* (
            userId: number,
        ) {
            const rows = yield* query(
                db
                    .select({
                        feedId: fs.feedId,
                        categoryId: fs.categoryId,
                        categoryName: c.name,
                        feedName: f.name,
                        customFeedName: fs.customFeedName,
                        feedUrl: f.feedUrl,
                        siteUrl: f.siteUrl,
                        faviconUrl: f.faviconUrl,
                        lastSuccessfulRefreshAt: f.lastSuccessfulRefreshAt,
                    })
                    .from(fs)
                    .innerJoin(f, eq(f.id, fs.feedId))
                    .innerJoin(
                        c,
                        and(eq(c.userId, fs.userId), eq(c.id, fs.categoryId)),
                    )
                    .where(eq(fs.userId, userId))
                    .orderBy(
                        sql`COALESCE(${fs.customFeedName}, ${f.name}) COLLATE NOCASE`,
                        fs.feedId,
                    )
                    .limit(MAX_COMPAT_SUBSCRIPTIONS),
            );
            return rows.map(({ feedName, customFeedName, ...row }) => ({
                ...row,
                title: customFeedName ?? feedName,
                siteUrl: row.siteUrl ?? '',
                faviconUrl: row.faviconUrl ?? '',
            }));
        }),

        listItemIds: Effect.fn('compat.items.ids')(function* (
            userId: number,
            filter: CompatibilityItemIdFilter,
            requestedLimit = MAX_COMPAT_ITEM_IDS,
            bounds: CompatibilityItemIdBounds = {},
        ) {
            const limit = Math.min(
                Math.max(1, Math.trunc(requestedLimit)),
                MAX_COMPAT_ITEM_IDS,
            );
            const rows = yield* query(itemIds(userId, filter, limit, bounds));
            return rows.map((row) => row.id);
        }),

        /** The visible entries among `entryIds`, in the requested order. */
        findEntries: Effect.fn('compat.entries.find')(function* (
            userId: number,
            entryIds: readonly number[],
        ) {
            const ids = [...new Set(entryIds)].slice(
                0,
                MAX_GOOGLE_CONTENT_ITEMS,
            );
            if (ids.length === 0) return [];
            const rows = yield* query(
                db
                    .select(entryFields)
                    .from(e)
                    .innerJoin(
                        fs,
                        and(eq(fs.feedId, e.feedId), eq(fs.userId, userId)),
                    )
                    .innerJoin(f, eq(f.id, e.feedId))
                    .leftJoin(
                        ei,
                        and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                    )
                    .leftJoin(ec, eq(ec.entryId, e.id))
                    .where(and(inIds(e.id, ids), isNull(ei.filteredAt))),
            );
            const byId = new Map(rows.map((row) => [row.id, toEntry(row)]));
            return ids.flatMap((id) => byId.get(id) ?? []);
        }),

        listFeverItems: Effect.fn('compat.fever.items')(function* (
            userId: number,
            cursor: FeverItemCursor,
        ) {
            // The stored per-subscription counts, instead of counting every
            // entry on each items call.
            const counts = subscriptionCounts(db, eq(fs.userId, userId));
            const page: SQL | undefined =
                cursor.sinceId !== undefined
                    ? gt(e.id, cursor.sinceId)
                    : cursor.maxId !== undefined
                      ? lte(e.id, cursor.maxId)
                      : undefined;
            const [[total], rows] = yield* batch([
                db
                    .select({
                        total: sql<number>`COALESCE(SUM(${counts.totalCount}), 0)`,
                    })
                    .from(counts),
                db
                    .select(entryFields)
                    .from(e)
                    // CROSS JOIN walks entries in ID order and stops after
                    // one page.
                    .crossJoin(fs)
                    .innerJoin(f, eq(f.id, e.feedId))
                    .leftJoin(
                        ei,
                        and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)),
                    )
                    .leftJoin(ec, eq(ec.entryId, e.id))
                    .where(
                        and(
                            eq(fs.feedId, e.feedId),
                            eq(fs.userId, userId),
                            isNull(ei.filteredAt),
                            page,
                        ),
                    )
                    .orderBy(cursor.sinceId === undefined ? desc(e.id) : e.id)
                    .limit(MAX_FEVER_ITEMS),
            ]);
            return { total: total?.total ?? 0, entries: rows.map(toEntry) };
        }),
    };
});

export class Compat extends Context.Service<Compat>()('larafeed/Compat', {
    make,
}) {
    static readonly layer = Layer.effect(Compat, make);
}

type Result<K extends keyof Compat['Service']> = Effect.Success<
    ReturnType<Compat['Service'][K]>
>;
export type CompatibilityCategory = Result<'listCategories'>[number];
export type CompatibilitySubscription = Result<'listSubscriptions'>[number];
