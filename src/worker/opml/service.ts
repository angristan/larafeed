import { Cause, Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import { Database } from '../db/database';
import { RateLimited, StorageError } from '../errors';
import { type FeedRefreshError, isFeedRefreshError } from '../feeds/errors';
import { validateFeedUrl } from '../feeds/policy';
import {
    type FeedUpdatedResult,
    makeFeedRefreshService,
} from '../feeds/service';
import { recordHandledFailure, spanNames } from '../observability';
import { prepareRefreshEntry } from '../refresh/entries';
import {
    DEFAULT_REFRESH_INTERVAL_MS,
    UNCHANGED_REFRESH_INTERVALS_MS,
} from '../refresh/types';
import {
    OpmlFeatureDisabled,
    OpmlItemRetryable,
    OpmlValidationError,
} from './errors';
import { parseOpml } from './parser';
import {
    flattenCategoryPath,
    OpmlRepository,
    type StartedItem,
} from './repository';
import { OPML_ITEM_ATTEMPTS } from './types';

const UNSTARTED_IMPORT_AGE_MS = 10 * 60_000;
const MAX_UNSTARTED_IMPORTS = 50;
const STALLED_IMPORT_AGE_MS = 15 * 60_000;
const MAX_STALLED_IMPORTS = 20;
/** Workflow states that will never finish the import. */
const DEAD_WORKFLOW_STATES: ReadonlySet<string> = new Set([
    'errored',
    'terminated',
]);

export interface OpmlOptions {
    /** Starts the import's workflow instance. */
    readonly startWorkflow: (importId: number) => Promise<void>;
    /** The import's workflow status, or 'unknown' when it can't be read. */
    readonly workflowStatus: (
        importId: number,
    ) => Promise<InstanceStatus['status']>;
    readonly discoverFeed: (
        url: string,
    ) => Effect.Effect<FeedUpdatedResult, FeedRefreshError>;
    /** Limits the OPML routes per user. */
    readonly rateLimiter: RateLimit;
    /** False stops new imports; running imports still finish. */
    readonly importEnabled: boolean;
    readonly generateId?: () => Effect.Effect<number, unknown>;
}

/** How one workflow step left an item. */
export type ItemOutcome = 'succeeded' | 'skipped' | 'failed' | 'already_done';

/** Catches failures and defects, like try/catch; interruption propagates. */
const catchAll =
    <B, E2, R2>(onError: (error: unknown) => Effect.Effect<B, E2, R2>) =>
    <A, E, R>(
        effect: Effect.Effect<A, E, R>,
    ): Effect.Effect<A | B, E2, R | R2> =>
        Effect.catchCause(effect, (cause) =>
            Cause.hasInterruptsOnly(cause)
                ? Effect.interrupt
                : onError(Cause.squash(cause)),
        );

const safeSiteUrl = (value: string | null): string | null => {
    if (value === null) return null;
    try {
        const url = new URL(value);
        if (
            (url.protocol !== 'http:' && url.protocol !== 'https:') ||
            url.username !== '' ||
            url.password !== '' ||
            (url.protocol === 'http:' &&
                url.port !== '' &&
                url.port !== '80') ||
            (url.protocol === 'https:' && url.port !== '' && url.port !== '443')
        ) {
            return null;
        }
        url.hash = '';
        return url.href.slice(0, 16_384);
    } catch {
        return null;
    }
};

/** A feed URL that no longer works may still lead to its site's feed. */
const shouldTrySiteUrl = (cause: unknown): boolean => {
    if (!isFeedRefreshError(cause)) return false;
    switch (cause._tag) {
        case 'FeedNetworkError':
        case 'FeedTimeoutError':
            return true;
        case 'FeedHttpError':
            return (
                cause.status === 404 ||
                cause.status === 410 ||
                cause.status >= 500
            );
        default:
            return false;
    }
};

const classifyFailure = (cause: unknown) => {
    if (isFeedRefreshError(cause)) {
        return {
            retryable: cause.retryable,
            errorClass: cause._tag,
            errorMessage:
                'reason' in cause
                    ? cause.reason
                    : 'status' in cause
                      ? `HTTP ${cause.status}`
                      : 'Feed verification failed',
        };
    }
    if (cause instanceof OpmlValidationError) {
        return {
            retryable: false,
            errorClass: cause._tag,
            errorMessage: cause.reason,
        };
    }
    return {
        retryable: true,
        errorClass:
            cause instanceof Error && cause.name
                ? cause.name
                : 'opml_processing_error',
        errorMessage:
            (cause instanceof Error && cause.message) ||
            'OPML item processing failed',
    };
};

const xmlEscape = (value: string): string =>
    value
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&apos;');

const feedOutline = (feed: {
    readonly canonicalTitle: string;
    readonly customTitle: string | null;
    readonly feedUrl: string;
    readonly siteUrl: string | null;
}) => {
    const title = xmlEscape(feed.customTitle ?? feed.canonicalTitle);
    const customTitle =
        feed.customTitle === null
            ? ''
            : ` customTitle="${xmlEscape(feed.customTitle)}"`;
    const htmlUrl =
        feed.siteUrl === null ? '' : ` htmlUrl="${xmlEscape(feed.siteUrl)}"`;
    return `      <outline type="rss" text="${title}" title="${title}"${customTitle} xmlUrl="${xmlEscape(feed.feedUrl)}"${htmlUrl} />`;
};

const make = (options: OpmlOptions) =>
    Effect.gen(function* () {
        const repository = yield* OpmlRepository;
        const nextId = options.generateId ?? generateSafeId;

        /**
         * Stores the import and its items, then starts its workflow. When
         * the workflow can't start, the import is failed instead of left
         * waiting.
         */
        const createImport = Effect.fn('opml.createImport')(function* (
            userId: number,
            source: string,
            filename?: string,
        ) {
            const parsed = yield* Effect.try({
                try: () => parseOpml(source),
                catch: (error) => error,
            });
            const importId = yield* nextId();
            const items = [];
            for (const item of parsed) {
                items.push({ ...item, id: yield* nextId() });
            }
            const created = yield* repository.createImport({
                id: importId,
                userId,
                filename: filename?.trim() || null,
                items,
                maxAttempts: OPML_ITEM_ATTEMPTS,
            });
            if (created.totalItems === 0) return created;
            yield* Effect.tryPromise({
                try: () => options.startWorkflow(importId),
                catch: (cause) => new StorageError({ cause }),
            }).pipe(
                Effect.tapError((error) =>
                    repository
                        .failImport(
                            importId,
                            'workflow_start_failed',
                            String(error.cause),
                        )
                        .pipe(Effect.ignore),
                ),
            );
            return created;
        });

        /** Discovers the item's feed, from its site when its URL broke. */
        const discover = (feedUrl: URL, siteUrl: string | null) =>
            options.discoverFeed(feedUrl.href).pipe(
                Effect.catch((cause) => {
                    if (!shouldTrySiteUrl(cause) || siteUrl === null) {
                        return Effect.fail(cause);
                    }
                    let site: URL;
                    try {
                        site = validateFeedUrl(siteUrl);
                    } catch {
                        return Effect.fail(cause);
                    }
                    return site.href === feedUrl.href
                        ? Effect.fail(cause)
                        : options.discoverFeed(site.href);
                }),
            );

        /** Verifies the item's feed and subscribes its user to it. */
        const subscribe = (item: StartedItem) =>
            Effect.gen(function* () {
                const feedUrl = yield* Effect.try({
                    try: () => validateFeedUrl(item.normalizedFeedUrl),
                    catch: (error) => error,
                });
                if (feedUrl.href !== item.normalizedFeedUrl) {
                    return yield* new OpmlValidationError({
                        reason: 'noncanonical_feed_url',
                    });
                }
                const startedAt = yield* Clock.currentTimeMillis;
                const discovered = yield* discover(feedUrl, item.siteUrl);
                const canonicalFeedUrl = yield* Effect.try({
                    try: () => validateFeedUrl(discovered.finalUrl).href,
                    catch: (error) => error,
                });
                const entries = yield* Effect.forEach(
                    discovered.entries,
                    (entry) => prepareRefreshEntry(entry, []),
                );
                const completedAt = yield* Clock.currentTimeMillis;
                const baseInterval =
                    entries.length === 0
                        ? UNCHANGED_REFRESH_INTERVALS_MS[0]
                        : DEFAULT_REFRESH_INTERVAL_MS;
                const refreshInterval = Math.max(
                    baseInterval,
                    discovered.publisherRefreshIntervalMs ?? 0,
                );
                return yield* repository.completeItem({
                    item,
                    categoryId: yield* nextId(),
                    historyId: yield* nextId(),
                    feedUrl: canonicalFeedUrl,
                    feedName:
                        discovered.feed.title ||
                        item.title?.trim() ||
                        feedUrl.hostname,
                    categoryName: flattenCategoryPath(item.categoryPath),
                    siteUrl: safeSiteUrl(
                        discovered.feed.siteUrl ?? item.siteUrl,
                    ),
                    faviconUrl: safeSiteUrl(discovered.feed.faviconUrl),
                    etag: discovered.etag,
                    lastModified: discovered.lastModified,
                    publisherRefreshIntervalMs:
                        discovered.publisherRefreshIntervalMs ?? null,
                    httpStatus: discovered.httpStatus,
                    durationMs: Math.max(0, completedAt - startedAt),
                    entries,
                    completedAt,
                    nextRefreshAt: completedAt + refreshInterval,
                });
            });

        /**
         * Records why the item failed. Fails with OpmlItemRetryable when a
         * later attempt may succeed, so the workflow step retries.
         */
        const recordFailure = (
            item: StartedItem,
            cause: unknown,
            lastAttempt: boolean,
        ) =>
            Effect.gen(function* () {
                const failure = classifyFailure(cause);
                const terminal = !failure.retryable || lastAttempt;
                recordHandledFailure(
                    spanNames.jobFailure,
                    {
                        'app.subsystem': 'opml',
                        'app.opml.import_id': item.importId,
                        'app.opml.item_id': item.itemId,
                        'app.job.attempt': item.attemptCount,
                        'app.job.max_attempts': item.maxAttempts,
                    },
                    {
                        errorClass: failure.errorClass,
                        stage: 'discovery',
                        retryable: !terminal,
                    },
                );
                yield* repository.recordFailure({ item, terminal, ...failure });
                if (!terminal) {
                    return yield* new OpmlItemRetryable({
                        errorClass: failure.errorClass,
                        reason: failure.errorMessage,
                    });
                }
                return 'failed' as const;
            });

        /**
         * One attempt at importing an item, run by a workflow step. The step
         * knows whether this is its last attempt; D1 only records it.
         */
        const importItem = Effect.fn('opml.importItem')(function* (
            itemId: number,
            attempt: { readonly lastAttempt: boolean },
        ) {
            const item = yield* repository.startItem(itemId);
            if (item === null) return 'already_done' as ItemOutcome;
            return yield* subscribe(item).pipe(
                Effect.map(
                    (completed): ItemOutcome =>
                        completed?.state ?? 'already_done',
                ),
                catchAll((cause) =>
                    recordFailure(item, cause, attempt.lastAttempt),
                ),
            );
        });

        /** The user's subscriptions as an OPML 2.0 document. */
        const exportOpml = Effect.fn('opml.export')(function* (userId: number) {
            const subscriptions = yield* repository.exportSubscriptions(userId);
            const categories = Map.groupBy(
                subscriptions,
                (subscription) => subscription.category,
            );
            const outlines = [...categories]
                .map(([category, feeds]) => {
                    const name = xmlEscape(category);
                    return `    <outline text="${name}" title="${name}">\n${feeds.map(feedOutline).join('\n')}\n    </outline>`;
                })
                .join('\n');
            return `<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>Larafeed subscriptions</title></head>\n  <body>\n${outlines}\n  </body>\n</opml>\n`;
        });

        /**
         * Fails imports whose workflow never started, and stalled imports
         * whose workflow errored or was terminated.
         */
        const runCron = Effect.fn('opml.cron')(function* () {
            const now = yield* Clock.currentTimeMillis;
            const unstarted = yield* repository.failUnstartedImports(
                now - UNSTARTED_IMPORT_AGE_MS,
                MAX_UNSTARTED_IMPORTS,
            );
            const stalled = yield* repository.stalledImports(
                now - STALLED_IMPORT_AGE_MS,
                MAX_STALLED_IMPORTS,
            );
            let dead = 0;
            for (const importId of stalled) {
                const status = yield* Effect.promise(() =>
                    options.workflowStatus(importId),
                );
                if (!DEAD_WORKFLOW_STATES.has(status)) continue;
                yield* repository.failImport(
                    importId,
                    `workflow_${status}`,
                    'Import workflow stopped',
                );
                dead += 1;
            }
            return { failedImports: unstarted + dead };
        });

        return {
            createImport,
            startImport: (importId: number) => repository.startImport(importId),
            importItem,
            giveUpItem: (input: Parameters<typeof repository.giveUpItem>[0]) =>
                repository.giveUpItem(input),
            exportOpml,
            runCron,
            requireImportEnabled: options.importEnabled
                ? Effect.void
                : Effect.fail(new OpmlFeatureDisabled()),
            /** Fails with RateLimited when the user used up `route`. */
            limit: (userId: number, route: 'create' | 'read' | 'export') =>
                Effect.tryPromise({
                    try: () =>
                        options.rateLimiter.limit({
                            key: `opml:${route}:${userId}`,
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

export class Opml extends Context.Service<Opml>()('larafeed/Opml', { make }) {
    static readonly layer = (options: OpmlOptions) =>
        Layer.effect(Opml, make(options));
}

export const opmlImportEnabled = (
    env: Pick<Env, 'OPML_IMPORT_ENABLED'>,
): boolean => env.OPML_IMPORT_ENABLED === 'true';

/** The workflow instance ID of an import: one instance per import. */
export const opmlWorkflowId = (importId: number) => `opml-import-${importId}`;

/** The OPML service's options from the environment. */
export const opmlOptions = (env: Env): OpmlOptions => {
    const feeds = makeFeedRefreshService();
    return {
        startWorkflow: async (importId) => {
            await env.OPML_IMPORT_WORKFLOW.create({
                id: opmlWorkflowId(importId),
                params: { importId },
            });
        },
        workflowStatus: async (importId) => {
            try {
                const instance = await env.OPML_IMPORT_WORKFLOW.get(
                    opmlWorkflowId(importId),
                );
                return (await instance.status()).status;
            } catch {
                return 'unknown';
            }
        },
        discoverFeed: (url) => feeds.discover(url),
        rateLimiter: env.AUTH_RATE_LIMITER,
        importEnabled: opmlImportEnabled(env),
    };
};

/** The OPML service, its repository, and the Database. */
export const opmlLayer = (env: Env) =>
    Opml.layer(opmlOptions(env)).pipe(
        Layer.provideMerge(OpmlRepository.layer),
        Layer.provideMerge(Database.layer(env.DB)),
    );
