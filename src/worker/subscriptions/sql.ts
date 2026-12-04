/**
 * The SQL vocabulary the subscription queries share: table aliases, the
 * ownership and category conditions, and the category list query.
 */
import { and, eq, exists, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/sqlite-core';

import type { Db } from '../db/database';
import {
    entries,
    entryContents,
    entryInteractions,
    feedRefreshes,
    feedSubscriptions,
    feeds,
    subscriptionCategories,
} from '../db/schema';

export const c = subscriptionCategories;
export const f = feeds;
export const fs = feedSubscriptions;
export const e = entries;
export const ec = entryContents;
export const ei = entryInteractions;
export const fr = feedRefreshes;
export const o = alias(entries, 'o');
export const n = alias(entries, 'n');
export const oi = alias(entryInteractions, 'oi');
export const ofs = alias(feedSubscriptions, 'ofs');
export type Entry = typeof o | typeof n;

export const one = sql`1`;
export const ownedBy = (userId: number, feedId: number) =>
    and(eq(fs.userId, userId), eq(fs.feedId, feedId));
export const categoryJoin = and(
    eq(c.userId, fs.userId),
    eq(c.id, fs.categoryId),
);

export const categoryExists = (db: Db, userId: number, categoryId: number) =>
    exists(
        db
            .select({ one })
            .from(c)
            .where(and(eq(c.userId, userId), eq(c.id, categoryId))),
    );
export const categories = (db: Db, where: SQL | undefined) =>
    db
        .select({
            id: c.id,
            name: c.name,
            subscriptionCount: db.$count(
                fs,
                and(eq(fs.userId, c.userId), eq(fs.categoryId, c.id)),
            ),
        })
        .from(c)
        .where(where)
        .orderBy(sql`${c.name} COLLATE NOCASE`, c.id);
