/** Normalized favicons, stored by the SHA-256 hash of their bytes. */
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

import { bytes } from './columns';

export const faviconAssets = sqliteTable('favicon_assets', {
    hash: text().primaryKey(),
    png: bytes().notNull(),
    createdAt: integer().notNull(),
});

export const faviconSvgAssets = sqliteTable('favicon_svg_assets', {
    hash: text().primaryKey(),
    svg: bytes().notNull(),
    createdAt: integer().notNull(),
});
