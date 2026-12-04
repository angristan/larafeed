/**
 * The SQL vocabulary the reader queries share: table aliases, the columns of
 * an entry row, and the scope, filter, and range conditions.
 */
import type {
    ReaderEntry,
    ReaderFilter,
    ReaderOrder,
} from '@shared/schemas/reader';
import {
    and,
    eq,
    gte,
    isNotNull,
    lt,
    type Placeholder,
    type SQL,
    sql,
} from 'drizzle-orm';
import type { SelectResultFields } from 'drizzle-orm/query-builders/select.types';
import { alias } from 'drizzle-orm/sqlite-core';

import { effectiveRead } from '../db/read-state';
import {
    entries,
    entryInteractions,
    feedSubscriptions,
    feeds,
} from '../db/schema';
import { feedFaviconUrl } from '../favicons/assets';

export type EntryScope<Id> =
    | { readonly type: 'all' }
    | { readonly type: 'feed'; readonly id: Id }
    | { readonly type: 'category'; readonly id: Id };
export type ReaderEntryScope = EntryScope<number>;

export const e = entries;
export const f = feeds;
export const fs = feedSubscriptions;
export const ei = entryInteractions;
// The per-feed page subquery's own entries and interactions.
export const pe = alias(entries, 'pe');
export const pei = alias(entryInteractions, 'pei');
export type EntryTable = typeof e | typeof pe;
type InteractionTable = typeof ei | typeof pei;

export const bool = (value: SQL) => value.mapWith((raw) => raw === 1);
export const entryFields = {
    id: e.id,
    feedId: e.feedId,
    title: e.title,
    url: e.url,
    author: e.author,
    publishedAt: e.publishedAt,
    createdAt: e.createdAt,
    feedName: f.name,
    customFeedName: fs.customFeedName,
    faviconUrl: f.faviconUrl,
    faviconAssetHash: f.faviconAssetHash,
    faviconIsDark: f.faviconIsDark,
    read: bool(effectiveRead()),
    starred: bool(sql`${ei.starredAt} IS NOT NULL`),
    archived: bool(sql`${ei.archivedAt} IS NOT NULL`),
};
export type EntryRow = SelectResultFields<typeof entryFields>;

export const toEntry = ({
    faviconAssetHash,
    ...row
}: EntryRow): ReaderEntry => ({
    ...row,
    faviconUrl: feedFaviconUrl({
        feedId: row.feedId,
        upstreamUrl: row.faviconUrl,
        assetHash: faviconAssetHash,
    }),
});

/** The placeholders of prepared reader queries. */
export const param = {
    userId: sql.placeholder('userId'),
    scopeId: sql.placeholder('scopeId'),
    cursorValue: sql.placeholder('cursorValue'),
    cursorId: sql.placeholder('cursorId'),
    from: sql.placeholder('from'),
    to: sql.placeholder('to'),
    limit: sql.placeholder('limit'),
    now: sql.placeholder('now'),
    dayStart: sql.placeholder('dayStart'),
};

// A bound value, or a placeholder of a prepared query.
export type Value = number | Placeholder;

export const scopeWhere = (scope: EntryScope<Value>, userId: Value) => {
    switch (scope.type) {
        case 'feed':
            return and(eq(fs.userId, userId), eq(e.feedId, scope.id));
        case 'category':
            return and(eq(fs.userId, userId), eq(fs.categoryId, scope.id));
        case 'all':
            return eq(fs.userId, userId);
    }
};
/** The same scope as `scopeWhere`, over `fs` only. */
export const subscriptionScopeWhere = (
    scope: EntryScope<Value>,
    userId: Value,
) =>
    scope.type === 'feed'
        ? and(eq(fs.userId, userId), eq(fs.feedId, scope.id))
        : scopeWhere(scope, userId);

export const filterWhere = (
    filter: ReaderFilter,
    entry: EntryTable = e,
    interaction: InteractionTable = ei,
): SQL | undefined => {
    switch (filter) {
        case 'unread':
            return sql`${effectiveRead(entry.id, interaction)} = 0`;
        case 'read':
            return sql`${effectiveRead(entry.id, interaction)} = 1`;
        case 'favorites':
            return isNotNull(interaction.starredAt);
        case 'all':
            return undefined;
    }
};

export const orderColumnOf = (orderBy: ReaderOrder, entry: EntryTable = e) =>
    orderBy === 'created_at' ? entry.createdAt : entry.publishedAt;

/** Bounds on the order column: inclusive `from`, exclusive `to`. */
export const rangeWhere = (
    orderBy: ReaderOrder,
    range: { readonly from?: Value; readonly to?: Value } | undefined,
    entry: EntryTable = e,
) => {
    const column = orderColumnOf(orderBy, entry);
    return and(
        range?.from === undefined ? undefined : gte(column, range.from),
        range?.to === undefined ? undefined : lt(column, range.to),
    );
};
