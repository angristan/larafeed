import { EntryFullContentResponse } from '@shared/schemas/fullContent';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { Clock, Context, Effect, Layer } from 'effect';

import { Database } from '../db/database';
import { entries, entryInteractions, feedSubscriptions } from '../db/schema';
import { InvariantError, NotFound, RateLimited, StorageError } from '../errors';
import { MAX_CONTENT_BYTES, sanitizeArticleHtml } from '../feeds/sanitize';
import {
    fullArticleImagePath,
    rewriteArticleImageUrls,
} from '../images/article';
import { parseSummaryConfig, type SummaryConfig } from '../summaries/config';
import {
    makeSummaryProvider,
    type SummaryProvider,
} from '../summaries/provider';
import { summarizeArticle } from '../summaries/text';
import {
    FullContentConfigError,
    FullContentDisabled,
    FullContentExtractError,
    FullContentSourceMissing,
    FullContentSummaryDisabled,
    FullContentTooLarge,
    FullContentUnavailable,
} from './errors';
import { type ArticlePageFetcher, makeArticlePageFetcher } from './fetch';
import {
    type FullContentStore,
    makeKvFullContentStore,
    type StoredFullContent,
} from './store';

export interface FullContentOptions {
    /** FULL_CONTENT_ENABLED: article fetching and its summaries. */
    readonly enabled: boolean;
    readonly summaryConfig: SummaryConfig;
    readonly store: FullContentStore;
    readonly fetchPage: ArticlePageFetcher;
    /** Absent when summaries are off or the AI binding is missing. */
    readonly provider?: SummaryProvider;
    /** Limits article fetches and summaries per user. */
    readonly limiter: RateLimit;
    /**
     * Points article images at the image proxy. Without it, the sanitized
     * source URLs stay, and images load where the CSP allows them.
     */
    readonly rewriteImages?: (
        entryId: number,
        html: string,
        baseUrl: string,
    ) => Promise<string>;
}

/**
 * The options from Worker bindings. Callers outside the web app (MCP) pass
 * `proxyImages: false`: proxied image URLs are relative to Larafeed and need
 * a browser session.
 */
export const fullContentOptions = (
    env: Env,
    { proxyImages }: { readonly proxyImages: boolean },
): Effect.Effect<FullContentOptions, FullContentConfigError> =>
    Effect.gen(function* () {
        const enabled = Reflect.get(env, 'FULL_CONTENT_ENABLED');
        const kv = env.FULL_CONTENT_KV;
        if (
            (enabled !== 'true' && enabled !== 'false') ||
            (enabled === 'true' && kv === undefined)
        ) {
            return yield* new FullContentConfigError();
        }
        const summaryConfig = yield* parseSummaryConfig(env).pipe(
            Effect.mapError(() => new FullContentConfigError()),
        );
        return {
            enabled: enabled === 'true',
            summaryConfig,
            store: makeKvFullContentStore(kv),
            fetchPage: makeArticlePageFetcher(),
            limiter: env.AUTH_RATE_LIMITER,
            ...(summaryConfig.enabled && env.AI
                ? { provider: makeSummaryProvider(summaryConfig, env.AI) }
                : {}),
            ...(proxyImages
                ? {
                      rewriteImages: (
                          entryId: number,
                          html: string,
                          baseUrl: string,
                      ) =>
                          rewriteArticleImageUrls(
                              entryId,
                              html,
                              baseUrl,
                              fullArticleImagePath,
                          ),
                  }
                : {}),
        };
    });

const e = entries;
const fs = feedSubscriptions;
const ei = entryInteractions;
const utf8 = new TextEncoder();

// Readability and linkedom load on the first extraction, not at Worker startup.
const extractArticle = (html: string) =>
    Effect.promise(() => import('./extract')).pipe(
        Effect.map((module) => module.extractArticle(html)),
    );

/** The article's main content, sanitized, or why there is none. */
const articleHtml = (page: { readonly html: string; readonly finalUrl: URL }) =>
    Effect.gen(function* () {
        const extracted = yield* extractArticle(page.html);
        if (extracted === null) return yield* new FullContentExtractError();
        const html = sanitizeArticleHtml(extracted.html, page.finalUrl);
        if (html.trim().length === 0) {
            return yield* new FullContentExtractError();
        }
        if (utf8.encode(html).byteLength > MAX_CONTENT_BYTES) {
            return yield* new FullContentTooLarge();
        }
        return html;
    });

const make = (options: FullContentOptions) =>
    Effect.gen(function* () {
        const { db, query } = yield* Database;
        const { store, summaryConfig } = options;
        const rewriteImages =
            options.rewriteImages ??
            ((_entryId: number, html: string) => Promise.resolve(html));

        // Built once with placeholders: opening an entry checks for its
        // full article, and building the query costs more CPU than running
        // it.
        const ownedEntry = db
            .select({ title: e.title, url: e.url })
            .from(e)
            .innerJoin(
                fs,
                and(
                    eq(fs.feedId, e.feedId),
                    eq(fs.userId, sql.placeholder('userId')),
                ),
            )
            .leftJoin(ei, and(eq(ei.userId, fs.userId), eq(ei.entryId, e.id)))
            .where(
                and(
                    eq(e.id, sql.placeholder('entryId')),
                    isNull(ei.filteredAt),
                ),
            )
            .limit(1)
            .prepare();

        /** The entry, if the user follows its feed and did not filter it. */
        const findOwnedEntry = Effect.fn('fullContent.entry.find')(function* (
            userId: number,
            entryId: number,
        ) {
            const entry = yield* query(ownedEntry.get({ userId, entryId }));
            return entry ?? (yield* new NotFound());
        });

        const toResponse = (record: StoredFullContent) =>
            Effect.tryPromise({
                try: async () =>
                    EntryFullContentResponse.make({
                        fullContent: {
                            entryId: record.entryId,
                            html: await rewriteImages(
                                record.entryId,
                                record.html,
                                record.sourceUrl,
                            ),
                            sourceUrl: record.sourceUrl,
                            fetchedAt: record.fetchedAt,
                            summary: record.summary,
                        },
                    }),
                catch: () =>
                    new InvariantError({ operation: 'fullContent.images' }),
            });

        // Concurrent writes of one entry store equivalent records, and the
        // last one wins.
        const save = (record: StoredFullContent) =>
            store.save(record).pipe(Effect.andThen(toResponse(record)));

        return {
            get: Effect.fn('fullContent.get')(function* (
                userId: number,
                entryId: number,
            ) {
                yield* findOwnedEntry(userId, entryId);
                const record = yield* store.load(entryId);
                return record === null
                    ? EntryFullContentResponse.make({ fullContent: null })
                    : yield* toResponse(record);
            }),

            /** Fetches the article page once and keeps it for every reader. */
            fetchContent: Effect.fn('fullContent.fetch')(function* (
                userId: number,
                entryId: number,
            ) {
                if (!options.enabled) return yield* new FullContentDisabled();
                const entry = yield* findOwnedEntry(userId, entryId);
                const existing = yield* store.load(entryId);
                if (existing !== null) return yield* toResponse(existing);
                if (entry.url === null) {
                    return yield* new FullContentSourceMissing();
                }
                const page = yield* options.fetchPage(entry.url);
                return yield* save({
                    version: 1,
                    entryId,
                    sourceUrl: page.finalUrl.href,
                    fetchedAt: yield* Clock.currentTimeMillis,
                    html: yield* articleHtml(page),
                    summary: null,
                });
            }),

            /**
             * Summarizes the fetched article once. A new fetch replaces the
             * record and with it the summary.
             */
            summarize: Effect.fn('fullContent.summarize')(function* (
                userId: number,
                entryId: number,
            ) {
                if (!options.enabled) return yield* new FullContentDisabled();
                if (!summaryConfig.enabled) {
                    return yield* new FullContentSummaryDisabled();
                }
                const entry = yield* findOwnedEntry(userId, entryId);
                const record = yield* store.load(entryId);
                if (record === null) return yield* new FullContentUnavailable();
                if (record.summary !== null) return yield* toResponse(record);
                if (options.provider === undefined) {
                    return yield* new InvariantError({
                        operation: 'fullContent.provider.missing',
                    });
                }
                const html = yield* summarizeArticle(
                    options.provider,
                    {
                        title: entry.title,
                        html: record.html,
                        url: record.sourceUrl,
                    },
                    'fullContent.provider.missing',
                );
                return yield* save({
                    ...record,
                    summary: {
                        html,
                        model: summaryConfig.model,
                        promptVersion: summaryConfig.promptVersion,
                        generatedAt: yield* Clock.currentTimeMillis,
                    },
                });
            }),

            limit: (userId: number) =>
                Effect.tryPromise({
                    try: () =>
                        options.limiter.limit({
                            key: `full-content:${userId}`,
                        }),
                    catch: (cause) => new StorageError({ cause }),
                }).pipe(
                    Effect.flatMap((outcome) =>
                        outcome.success
                            ? Effect.void
                            : Effect.fail(new RateLimited()),
                    ),
                ),
        };
    });

export class FullContent extends Context.Service<FullContent>()(
    'larafeed/FullContent',
    { make },
) {
    static readonly layer = (options: FullContentOptions) =>
        Layer.effect(FullContent, make(options));
}

export type FullContentService = FullContent['Service'];
