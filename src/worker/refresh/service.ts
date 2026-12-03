import { Cause, Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import {
    recordHandledFailure,
    safeErrorClass,
    spanNames,
} from '../observability';
import {
    ManualRefreshCooldownError,
    RefreshFiltersChangedError,
} from './errors';
import { RefreshRepository } from './repository';
import {
    FEED_REFRESH_RETENTION_MS,
    MANUAL_REFRESH_COOLDOWN_MS,
    MAX_DUE_FEEDS,
    MAX_FAILED_REFRESH_BACKOFF_MS,
    MAX_HISTORY_CLEANUP,
    type RefreshProcessor,
    type RefreshProcessorResult,
    type RefreshTarget,
} from './types';

/** A refresh workflow instance to start. */
export interface RefreshStart {
    readonly id: string;
    readonly target: RefreshTarget;
}

export interface RefreshOptions {
    readonly processor: RefreshProcessor;
    /**
     * Starts refresh workflow instances. An ID that already exists is not
     * an error: the refresh it names already started.
     */
    readonly start: (
        refreshes: readonly RefreshStart[],
    ) => Effect.Effect<{ readonly started: number }, unknown>;
    readonly scheduleFavicon?: (
        feedId: number,
    ) => Effect.Effect<unknown, unknown>;
    readonly generateId?: () => Effect.Effect<number, unknown>;
}

/** What a refresh did, as the workflow step stores it. */
export type RefreshOutcome =
    | 'succeeded'
    | 'not_modified'
    | 'failed'
    | 'superseded';

/** A due feed that waited this long gets a new instance ID. */
export const SCHEDULED_ROUND_MS = 60 * 60_000;

/**
 * The instance ID of a scheduled refresh: one per feed and slot, and a new
 * one each hour the feed stays due, so a refresh whose instance failed is
 * tried again.
 */
export const scheduledRefreshId = (
    feed: { readonly id: number; readonly nextRefreshAt: number },
    now: number,
) => {
    const round = Math.floor(
        Math.max(0, now - feed.nextRefreshAt) / SCHEDULED_ROUND_MS,
    );
    return `refresh-${feed.id}-${feed.nextRefreshAt}-${round}`;
};

const limit = (value: number | undefined, maximum: number): number =>
    Math.max(1, Math.min(maximum, Math.trunc(value ?? maximum)));

const errorDetails = (cause: unknown) =>
    cause instanceof Error
        ? {
              errorClass: cause.name || 'processor_error',
              errorMessage: cause.message,
          }
        : {
              errorClass: 'processor_error',
              errorMessage: 'Feed refresh processor failed',
          };

const make = Effect.fnUntraced(function* (options: RefreshOptions) {
    const repository = yield* RefreshRepository;
    const { generateId = generateSafeId } = options;

    /** Starts a refresh for each due feed. */
    const scheduleDue = Effect.fn('refresh.scheduleDue')(function* (
        requestedLimit?: number,
    ) {
        const now = yield* Clock.currentTimeMillis;
        const feeds = yield* repository.listDueFeeds(
            now,
            limit(requestedLimit, MAX_DUE_FEEDS),
        );
        if (feeds.length === 0) return { due: 0, started: 0 };
        const { started } = yield* options.start(
            feeds.map((feed) => ({
                id: scheduledRefreshId(feed, now),
                target: { feedId: feed.id, slot: feed.nextRefreshAt },
            })),
        );
        return { due: feeds.length, started };
    });

    /**
     * Starts a refresh of the feed now, unless it refreshed in the last
     * five minutes. `id` names the instance; the same ID starts nothing new.
     */
    const requestManual = Effect.fn('refresh.requestManual')(function* (
        feedId: number,
        id: string,
    ) {
        const feed = yield* repository.currentSlot(feedId);
        if (feed === null) {
            return yield* Effect.die(new Error('Subscribed feed is missing'));
        }
        const now = yield* Clock.currentTimeMillis;
        const retryAt =
            (feed.lastSuccessfulRefreshAt ?? 0) + MANUAL_REFRESH_COOLDOWN_MS;
        if (retryAt > now) {
            return yield* new ManualRefreshCooldownError({ feedId, retryAt });
        }
        yield* options.start([{ id, target: { feedId, slot: feed.slot } }]);
        return { operationId: id };
    });

    const process = (input: Parameters<RefreshProcessor>[0]) =>
        options.processor(input).pipe(
            Effect.catchDefect((cause) =>
                Effect.succeed<RefreshProcessorResult>({
                    type: 'failure',
                    retryable: true,
                    ...errorDetails(cause),
                }),
            ),
        );

    /**
     * Fetches the feed and stores the result. Running it again for the same
     * target stores nothing more: the first run moved the feed off the
     * slot. A failed fetch is a result, stored with a backoff; only D1 or
     * runtime errors fail the effect, and the workflow retries those.
     */
    const refreshFeed = Effect.fn('refresh.refreshFeed')(function* (
        target: RefreshTarget,
    ) {
        const feed = yield* repository.loadFeedInput(target);
        if (feed === null) return 'superseded' as const;
        const result = yield* process(feed);
        const completedAt = yield* Clock.currentTimeMillis;
        const historyId = yield* generateId();

        if (result.type === 'failure') {
            recordHandledFailure(
                spanNames.jobFailure,
                { 'app.subsystem': 'refresh', 'app.feed.id': target.feedId },
                {
                    errorClass: result.errorClass,
                    stage: 'processor',
                    retryable: result.retryable,
                    ...(result.httpStatus === undefined
                        ? {}
                        : { httpStatus: result.httpStatus }),
                    ...(result.retryAfterMs === undefined
                        ? {}
                        : { retryAfterMs: result.retryAfterMs }),
                },
            );
            const recorded = yield* repository.recordRefreshFailure({
                target,
                historyId,
                failedAt: completedAt,
                markGone: result.markGone,
                ...(result.movedToUrl === undefined
                    ? {}
                    : { movedToUrl: result.movedToUrl }),
                errorClass: result.errorClass,
                errorMessage: result.errorMessage,
                httpStatus: result.httpStatus ?? null,
                durationMs: result.durationMs ?? null,
                retryAfterAt:
                    result.retryAfterMs === undefined
                        ? null
                        : completedAt +
                          Math.min(
                              MAX_FAILED_REFRESH_BACKOFF_MS,
                              result.retryAfterMs,
                          ),
            });
            return recorded === 'recorded'
                ? ('failed' as const)
                : ('superseded' as const);
        }

        const committed = yield* repository.commitRefresh({
            target,
            subscriptionFilterRevisions: feed.subscriptionFilters.map(
                ({ userId, filterRevision }) => ({ userId, filterRevision }),
            ),
            historyId,
            completedAt,
            etag: result.etag,
            lastModified: result.lastModified,
            nextRefreshAt: result.nextRefreshAt ?? null,
            publisherRefreshIntervalMs: result.publisherRefreshIntervalMs,
            httpStatus: result.httpStatus,
            durationMs: result.durationMs ?? null,
            notModified: result.type === 'not_modified',
            ...(result.type === 'success'
                ? {
                      feedName: result.feedName,
                      siteUrl: result.siteUrl,
                      faviconUrl: result.faviconUrl,
                  }
                : {}),
            entries: result.type === 'success' ? result.entries : [],
        });
        if (committed === 'stale') {
            const current = yield* repository.currentSlot(target.feedId);
            if (current?.slot === target.slot) {
                return yield* new RefreshFiltersChangedError({
                    feedId: target.feedId,
                });
            }
            return 'superseded' as const;
        }
        return result.type === 'not_modified'
            ? ('not_modified' as const)
            : ('succeeded' as const);
    });

    /**
     * Asks the favicon jobs to look at the feed. It never fails: the
     * favicon cron finds the feed later if this does not work.
     */
    const scheduleFavicon = Effect.fn('refresh.scheduleFavicon')(function* (
        feedId: number,
    ) {
        if (options.scheduleFavicon === undefined) return;
        yield* options.scheduleFavicon(feedId).pipe(
            Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                    ? Effect.failCause(cause)
                    : Effect.sync(() =>
                          recordHandledFailure(
                              spanNames.jobFailure,
                              {
                                  'app.subsystem': 'refresh',
                                  'app.feed.id': feedId,
                              },
                              {
                                  errorClass: safeErrorClass(
                                      Cause.squash(cause),
                                  ),
                                  stage: 'schedule_favicon',
                                  retryable: true,
                              },
                          ),
                      ),
            ),
        );
    });

    /** Deletes refresh history past its retention. */
    const cleanupHistory = Effect.fn('refresh.cleanupHistory')(function* (
        requestedLimit?: number,
    ) {
        const now = yield* Clock.currentTimeMillis;
        return yield* repository.cleanupRefreshHistory(
            Math.max(0, now - FEED_REFRESH_RETENTION_MS),
            limit(requestedLimit, MAX_HISTORY_CLEANUP),
        );
    });

    return {
        scheduleDue,
        requestManual,
        refreshFeed,
        scheduleFavicon,
        cleanupHistory,
    };
});

/** Plans, runs, and stores feed refreshes. */
export class Refresh extends Context.Service<Refresh>()('larafeed/Refresh', {
    make,
}) {
    static readonly layer = (options: RefreshOptions) =>
        Layer.effect(Refresh, make(options)).pipe(
            Layer.provide(RefreshRepository.layer),
        );
}
