import { Cause, Clock, Context, Effect, Layer } from 'effect';

import { generateRandomToken, generateSafeId } from '../auth/crypto';
import { Database } from '../db/database';
import { RateLimited, StorageError } from '../errors';
import { type FeedRefreshError, isFeedRefreshError } from '../feeds/errors';
import { validateFeedUrl } from '../feeds/policy';
import {
    type FeedUpdatedResult,
    makeFeedRefreshService,
} from '../feeds/service';
import {
    DEFAULT_REFRESH_INTERVAL_MS,
    UNCHANGED_REFRESH_INTERVALS_MS,
} from '../jobs';
import {
    recordHandledFailure,
    safeErrorClass,
    spanNames,
    type TelemetrySpanName,
} from '../observability';
import { prepareRefreshEntry } from '../refresh/entries';
import { OpmlFeatureDisabled, OpmlValidationError } from './errors';
import { parseOpml } from './parser';
import {
    flattenCategoryPath,
    type LeasedOutboxMessage,
    OpmlRepository,
} from './repository';
import {
    DEFAULT_ITEM_MAX_ATTEMPTS,
    DEFAULT_JOB_LEASE_MS,
    DEFAULT_OUTBOX_LEASE_MS,
    MAX_BACKOFF_MS,
    MAX_OUTBOX_BATCH,
    MAX_QUEUE_SEND_BATCH,
    MAX_RECOVERY_BATCH,
    type OpmlQueueMessage,
} from './types';

const ACTIVE_RECOVERY_AGE_MS = 10 * 60_000;
const ORCHESTRATION_RETRY_MS = 30_000;

export interface OpmlOptions {
    /** Sends operation IDs to the OPML Queue. */
    readonly sendBatch: (
        messages: readonly OpmlQueueMessage[],
    ) => Promise<void>;
    readonly discoverFeed: (
        url: string,
    ) => Effect.Effect<FeedUpdatedResult, FeedRefreshError>;
    /** Limits the OPML routes per user. */
    readonly rateLimiter: RateLimit;
    /** False stops new imports; queued work still finishes. */
    readonly importEnabled: boolean;
    readonly generateId?: () => Effect.Effect<number, unknown>;
}

export type OpmlQueueDecision =
    | { readonly action: 'ack' | 'dead'; readonly reason: string }
    | {
          readonly action: 'retry';
          readonly reason: string;
          readonly retryDelaySeconds: number;
      };

const limit = (value: number | undefined, maximum: number) =>
    Math.max(1, Math.min(maximum, Math.trunc(value ?? maximum)));

export const opmlRetryBackoffMs = (attempt: number): number => {
    const exponent = Math.max(0, Math.min(20, Math.trunc(attempt) - 1));
    return Math.min(MAX_BACKOFF_MS, 30_000 * 2 ** exponent);
};

export const decodeOpmlQueueMessage = (
    body: unknown,
): OpmlQueueMessage | null => {
    if (
        typeof body !== 'object' ||
        body === null ||
        !('operationId' in body) ||
        typeof body.operationId !== 'string' ||
        body.operationId.length === 0 ||
        body.operationId.length > 256 ||
        Object.keys(body).length !== 1
    ) {
        return null;
    }
    return { operationId: body.operationId };
};

const retry = (
    reason: string,
    now: number,
    retryAt: number,
): OpmlQueueDecision => ({
    action: 'retry',
    reason,
    retryDelaySeconds: Math.max(1, Math.ceil((retryAt - now) / 1_000)),
});

/** Catches failures and defects, like try/catch; interruption propagates. */
const catchAll =
    <B, R2>(onError: (error: unknown) => Effect.Effect<B, never, R2>) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.catchCause(effect, (cause) =>
            Cause.hasInterruptsOnly(cause)
                ? Effect.failCause(cause)
                : onError(Cause.squash(cause)),
        );

const reportFailure = (
    span: TelemetrySpanName,
    errorClass: string,
    stage: string,
    attributes: Record<string, string | number>,
    retryable = true,
) =>
    Effect.sync(() =>
        recordHandledFailure(
            span,
            { 'app.subsystem': 'opml', ...attributes },
            { errorClass, stage, retryable },
        ),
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
                const id = yield* nextId();
                items.push({
                    ...item,
                    id,
                    jobId: yield* nextId(),
                    outboxId: yield* nextId(),
                    operationId: `opml-import:${importId}:${item.position}:${id}`,
                });
            }
            return yield* repository.createImport({
                id: importId,
                userId,
                filename: filename?.trim() || null,
                items,
                maxAttempts: DEFAULT_ITEM_MAX_ATTEMPTS,
            });
        });

        /**
         * Sends one leased batch, then records the outcome. A send that
         * fails returns the messages to the outbox. When D1 then fails too,
         * the outcome is ambiguous: the lease expires and the same
         * operation IDs are sent again, which consumers handle.
         */
        const dispatchBatch = (
            messages: readonly LeasedOutboxMessage[],
            leasedAt: number,
        ) =>
            Effect.gen(function* () {
                const batchSize = { 'app.queue.batch_size': messages.length };
                const sendFailure = yield* Effect.tryPromise({
                    try: () =>
                        options.sendBatch(
                            messages.map(({ operationId }) => ({
                                operationId,
                            })),
                        ),
                    catch: (cause) => cause,
                }).pipe(
                    Effect.as(undefined),
                    catchAll((cause) => Effect.succeed({ cause })),
                );
                const failed = (stage: string) =>
                    catchAll((error) =>
                        reportFailure(
                            spanNames.dispatchFailure,
                            safeErrorClass(error),
                            stage,
                            {
                                ...batchSize,
                                'app.failure.stage': stage,
                            },
                        ).pipe(Effect.as('ambiguous' as const)),
                    );
                if (sendFailure === undefined) {
                    return yield* repository
                        .markDispatchedBatch(messages, leasedAt)
                        .pipe(
                            Effect.as('sent' as const),
                            failed('outbox_mark_dispatched'),
                        );
                }
                const { cause } = sendFailure;
                yield* reportFailure(
                    spanNames.dispatchFailure,
                    safeErrorClass(cause),
                    'queue_send',
                    { ...batchSize, 'app.failure.stage': 'queue_send' },
                );
                const attempt = Math.max(
                    ...messages.map((message) => message.attemptCount + 1),
                );
                return yield* repository
                    .releaseOutboxBatch({
                        messages,
                        now: leasedAt,
                        availableAt: leasedAt + opmlRetryBackoffMs(attempt),
                        errorClass:
                            cause instanceof Error
                                ? cause.name
                                : 'queue_send_error',
                        errorMessage:
                            cause instanceof Error
                                ? cause.message
                                : 'Queue batch send failed',
                    })
                    .pipe(
                        Effect.as('released' as const),
                        failed('outbox_release'),
                    );
            });

        /**
         * Leases due outbox messages and sends their operation IDs, the
         * whole wire contract, in Queue batches. D1 keeps the user, URL and
         * category data.
         */
        const dispatchOutbox = Effect.fn('opml.dispatchOutbox')(function* (
            requestedLimit?: number,
            importId?: number,
        ) {
            const leasedAt = yield* Clock.currentTimeMillis;
            const leased = yield* repository.leaseOutbox({
                owner: `opml-outbox:${yield* generateRandomToken()}`,
                leaseMs: DEFAULT_OUTBOX_LEASE_MS,
                limit: limit(requestedLimit, MAX_OUTBOX_BATCH),
                importId,
            });
            const result = { sent: 0, released: 0, ambiguous: 0 };
            for (
                let offset = 0;
                offset < leased.length;
                offset += MAX_QUEUE_SEND_BATCH
            ) {
                const messages = leased.slice(
                    offset,
                    offset + MAX_QUEUE_SEND_BATCH,
                );
                const outcome = yield* dispatchBatch(messages, leasedAt);
                result[outcome] += messages.length;
            }
            return { leased: leased.length, ...result };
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

        type Claim = Extract<
            Effect.Success<ReturnType<typeof repository.claimJob>>,
            { readonly type: 'claimed' }
        >['claim'];

        /** Verifies the item's feed and subscribes its user to it. */
        const completeItem = (claim: Claim) =>
            Effect.gen(function* () {
                const feedUrl = yield* Effect.try({
                    try: () => validateFeedUrl(claim.normalizedFeedUrl),
                    catch: (error) => error,
                });
                if (feedUrl.href !== claim.normalizedFeedUrl) {
                    return yield* new OpmlValidationError({
                        reason: 'noncanonical_feed_url',
                    });
                }
                const startedAt = yield* Clock.currentTimeMillis;
                const discovered = yield* discover(feedUrl, claim.siteUrl);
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
                    claim,
                    categoryId: yield* nextId(),
                    historyId: yield* nextId(),
                    feedUrl: canonicalFeedUrl,
                    feedName:
                        discovered.feed.title ||
                        claim.title?.trim() ||
                        feedUrl.hostname,
                    categoryName: flattenCategoryPath(claim.categoryPath),
                    siteUrl: safeSiteUrl(
                        discovered.feed.siteUrl ?? claim.siteUrl,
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

        /** Records why the item failed, and when its job may retry. */
        const recordFailure = (claim: Claim, cause: unknown) =>
            Effect.gen(function* () {
                const failure = classifyFailure(cause);
                yield* reportFailure(
                    spanNames.jobFailure,
                    failure.errorClass,
                    'discovery',
                    {
                        'app.opml.import_id': claim.importId,
                        'app.opml.item_id': claim.itemId,
                        'app.job.attempt': claim.attemptCount,
                        'app.job.max_attempts': claim.maxAttempts,
                    },
                    failure.retryable,
                );
                const failedAt = yield* Clock.currentTimeMillis;
                const recorded = yield* repository.recordFailure({
                    claim,
                    retryable: failure.retryable,
                    retryAt: failedAt + opmlRetryBackoffMs(claim.attemptCount),
                    errorClass: failure.errorClass,
                    errorMessage: failure.errorMessage,
                });
                return recorded.availableAt === null
                    ? ({ action: 'dead', reason: 'terminal_failure' } as const)
                    : retry(
                          'retryable_failure',
                          failedAt,
                          recorded.availableAt,
                      );
            });

        const processMessage = (
            message: OpmlQueueMessage,
            requestedOwner: string | undefined,
            now: number,
        ) =>
            Effect.gen(function* () {
                const owner =
                    requestedOwner ??
                    `opml-item:${yield* generateRandomToken()}`;
                const result = yield* repository.claimJob({
                    operationId: message.operationId,
                    owner,
                    leaseMs: DEFAULT_JOB_LEASE_MS,
                });
                switch (result.type) {
                    case 'completed':
                        return { action: 'ack', reason: result.state } as const;
                    case 'dead':
                        return {
                            action: 'dead',
                            reason: result.state,
                        } as const;
                    case 'missing':
                        return {
                            action: 'dead',
                            reason: 'missing_job',
                        } as const;
                    case 'busy':
                        return retry('job_busy', now, result.retryAt);
                    case 'unavailable':
                        return retry('job_unavailable', now, result.retryAt);
                    case 'claimed':
                        return yield* completeItem(result.claim).pipe(
                            Effect.map(
                                ({ state }): OpmlQueueDecision => ({
                                    action: 'ack',
                                    reason: state,
                                }),
                            ),
                            catchAll((cause) =>
                                Effect.succeed({ failed: cause }),
                            ),
                            Effect.flatMap((outcome) =>
                                'failed' in outcome
                                    ? recordFailure(
                                          result.claim,
                                          outcome.failed,
                                      )
                                    : Effect.succeed(outcome),
                            ),
                        );
                }
            });

        /**
         * Processes one Queue message and says what to do with it. A
         * failure outside the item's own work retries the message later.
         */
        const processQueueMessage = Effect.fn('opml.processQueueMessage')(
            function* (body: unknown, owner?: string) {
                const message = decodeOpmlQueueMessage(body);
                if (message === null) {
                    return {
                        action: 'dead',
                        reason: 'invalid_message',
                    } as OpmlQueueDecision;
                }
                const now = yield* Clock.currentTimeMillis;
                return yield* processMessage(message, owner, now).pipe(
                    catchAll((cause) =>
                        reportFailure(
                            spanNames.jobFailure,
                            safeErrorClass(cause),
                            'orchestration',
                            { 'app.failure.stage': 'orchestration' },
                        ).pipe(
                            Effect.as(
                                retry(
                                    'orchestration_error',
                                    now,
                                    now + ORCHESTRATION_RETRY_MS,
                                ),
                            ),
                        ),
                    ),
                );
            },
        );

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
         * Recovers stale work, then dispatches due outbox messages unless
         * `dispatch` is false.
         */
        const runCron = Effect.fn('opml.cron')(function* (
            input: {
                readonly dispatch?: boolean;
                readonly dispatchLimit?: number;
                readonly recoveryLimit?: number;
            } = {},
        ) {
            const now = yield* Clock.currentTimeMillis;
            const recoveryLimit = limit(
                input.recoveryLimit,
                MAX_RECOVERY_BATCH,
            );
            const recoveredJobs =
                yield* repository.recoverStaleJobs(recoveryLimit);
            const recovery = yield* repository.recoverActiveImports(
                Math.max(0, now - ACTIVE_RECOVERY_AGE_MS),
                recoveryLimit,
            );
            const dispatched =
                input.dispatch === false
                    ? { leased: 0, sent: 0, released: 0, ambiguous: 0 }
                    : yield* dispatchOutbox(input.dispatchLimit);
            return {
                recoveredJobs,
                recoveredImports: recovery.imports,
                redispatchedJobs: recovery.jobs,
                dispatched,
            };
        });

        return {
            importEnabled: options.importEnabled,
            createImport,
            dispatchOutbox,
            processQueueMessage,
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

/** The OPML service's options from the environment. */
export const opmlOptions = (env: Env): OpmlOptions => {
    const feeds = makeFeedRefreshService();
    return {
        sendBatch: async (messages) => {
            const queue: Queue<OpmlQueueMessage> | undefined =
                env.OPML_IMPORT_QUEUE;
            if (queue === undefined) {
                throw new Error('OPML_IMPORT_QUEUE binding is unavailable');
            }
            await queue.sendBatch(
                messages.map((body) => ({ body, contentType: 'json' })),
            );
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
