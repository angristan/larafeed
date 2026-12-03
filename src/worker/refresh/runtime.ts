import { Cause, Clock, Context, Effect, Layer, Schema } from 'effect';

import { faviconRefreshEnabled } from '../favicons/cron';
import { makeFaviconRuntime } from '../favicons/runtime';
import {
    FeedHttpError,
    type FeedRefreshError,
    isFeedRefreshError,
    makeFeedRefreshService,
    validateFeedUrl,
} from '../feeds';
import {
    compileFilterRules,
    matchesSubscriptionFilter,
} from '../subscriptions/filter';
import { prepareRefreshEntry } from './entries';
import { Refresh, type RefreshStart } from './service';
import type {
    FeedRefreshInput,
    RefreshFailure,
    RefreshProcessor,
    RefreshProcessorResult,
    RefreshTarget,
} from './types';

export interface RefreshRuntimeConfig {
    readonly schedulerEnabled: boolean;
    readonly dueLimit: number;
}

/** The refresh configuration or a binding it needs is broken. */
export class RefreshUnavailable extends Schema.TaggedError<RefreshUnavailable>()(
    'RefreshUnavailable',
    { cause: Schema.Defect() },
) {}

export class RefreshConfig extends Context.Service<
    RefreshConfig,
    RefreshRuntimeConfig
>()('larafeed/RefreshConfig') {}

const parseBoolean = (name: string, value: string): boolean => {
    if (value === 'true') return true;
    if (value === 'false') return false;
    throw new Error(`${name} must be true or false`);
};

const parseDueLimit = (value: string): number => {
    if (!/^[1-9]\d*$/u.test(value)) {
        throw new Error('REFRESH_DUE_LIMIT must be a positive integer');
    }
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed > 100) {
        throw new Error('REFRESH_DUE_LIMIT must be at most 100');
    }
    return parsed;
};

export const parseRefreshRuntimeConfig = (env: Env): RefreshRuntimeConfig => ({
    schedulerEnabled: parseBoolean(
        'REFRESH_SCHEDULER_ENABLED',
        env.REFRESH_SCHEDULER_ENABLED,
    ),
    dueLimit: parseDueLimit(env.REFRESH_DUE_LIMIT),
});

export const resolveFeedFaviconUrl = (
    metadataUrl: string | null,
    siteUrl: string | null,
): string | null => {
    if (metadataUrl !== null) {
        try {
            return validateFeedUrl(metadataUrl).href;
        } catch {
            // Invalid feed-controlled icon metadata falls back to the site origin.
        }
    }
    if (siteUrl === null) return null;
    try {
        const site = validateFeedUrl(siteUrl);
        return new URL('/favicon.ico', site.origin).href;
    } catch {
        return null;
    }
};

const parseErrorMessages = {
    empty_document: 'Feed URL returned an empty document',
    forbidden_declaration:
        'Feed uses XML DOCTYPE or ENTITY declarations, which are not allowed',
    html_page:
        'Feed URL returned a web page instead of a feed. The site may block automated readers, or the feed may have moved.',
    malformed_json: 'Feed is not valid JSON',
    malformed_xml: 'Feed is not valid XML',
    too_many_entries: 'Feed has too many entries',
    unsupported_feed: 'Document is not an RSS, Atom, RDF or JSON feed',
} as const;

/** A message the subscriber can act on, stored with the failed refresh. */
const refreshErrorMessage = (cause: FeedRefreshError): string => {
    switch (cause._tag) {
        case 'FeedHttpError':
            return `Feed returned HTTP ${cause.status}`;
        case 'FeedParseError':
            return parseErrorMessages[cause.reason];
        case 'FeedSizeError':
            return `Feed is larger than ${Math.floor(cause.limitBytes / 1_048_576)} MB`;
        case 'FeedTimeoutError':
            return `Feed did not respond within ${Math.round(cause.timeoutMs / 1_000)} seconds`;
        case 'FeedNetworkError':
            return 'Could not connect to the feed server';
        case 'FeedPolicyError':
            return `Feed URL is not allowed (${cause.reason.replaceAll('_', ' ')})`;
    }
};

const isHtmlPage = (cause: unknown): boolean =>
    isFeedRefreshError(cause) &&
    cause._tag === 'FeedParseError' &&
    cause.reason === 'html_page';

const classifiedFailure = (
    cause: unknown,
    durationMs: number,
): RefreshFailure => {
    if (!isFeedRefreshError(cause)) {
        return {
            type: 'failure',
            retryable: true,
            errorClass: 'refresh_unknown',
            errorMessage: 'Feed refresh failed',
            durationMs,
        };
    }

    const status = cause instanceof FeedHttpError ? cause.status : undefined;
    const missing = status === 404 || status === 410;
    return {
        type: 'failure',
        retryable: missing || cause.retryable,
        ...(missing ? { markGone: true } : {}),
        ...(cause instanceof FeedHttpError && cause.retryAfterMs !== undefined
            ? { retryAfterMs: cause.retryAfterMs }
            : {}),
        errorClass: cause._tag,
        errorMessage: refreshErrorMessage(cause),
        ...(status === undefined ? {} : { httpStatus: status }),
        durationMs,
    };
};

const sameFeedUrl = (left: string, right: string): boolean => {
    try {
        return validateFeedUrl(left).href === validateFeedUrl(right).href;
    } catch {
        return left === right;
    }
};

export const makeRefreshProcessor = (
    options: { readonly fetch?: typeof globalThis.fetch } = {},
): RefreshProcessor => {
    const feedService = makeFeedRefreshService(options);

    /**
     * A feed URL that answers 404 or 410, or a web page, has often moved.
     * Look for the feeds its site advertises, or serves at common paths,
     * and return the first one that is a different feed.
     */
    const findMovedFeed = (input: FeedRefreshInput) => {
        let siteUrl: string;
        try {
            siteUrl = input.siteUrl ?? new URL(input.feedUrl).origin;
        } catch {
            return Effect.succeed(null);
        }
        return feedService.discoverCandidates(siteUrl).pipe(
            Effect.map(
                ({ candidates }) =>
                    candidates.find(
                        ({ result }) =>
                            !sameFeedUrl(result.finalUrl, input.feedUrl),
                    )?.result.finalUrl ?? null,
            ),
            Effect.orElseSucceed(() => null),
        );
    };

    const refresh = Effect.fnUntraced(function* (
        input: FeedRefreshInput,
        elapsed: Effect.Effect<number>,
    ) {
        const result = yield* feedService.refresh({
            url: input.feedUrl,
            etag: input.etag,
            lastModified: input.lastModified,
        });
        const durationMs = yield* elapsed;
        if (result.kind === 'not-modified') {
            return {
                type: 'not_modified',
                etag: result.etag,
                lastModified: result.lastModified,
                publisherRefreshIntervalMs: result.publisherRefreshIntervalMs,
                httpStatus: 304,
                durationMs,
            } satisfies RefreshProcessorResult;
        }

        const siteUrl = result.feed.siteUrl ?? input.siteUrl;
        const filters = input.subscriptionFilters.map(({ userId, rules }) => ({
            userId,
            rules: compileFilterRules(rules),
        }));
        const entries = yield* Effect.forEach(result.entries, (entry) => {
            const candidate = {
                title: entry.title,
                author: entry.author,
                contentHtml: entry.contentHtml,
            };
            const filteredUserIds = filters
                .filter(({ rules }) =>
                    matchesSubscriptionFilter(candidate, rules),
                )
                .map(({ userId }) => userId);
            return prepareRefreshEntry(entry, filteredUserIds);
        });
        return {
            type: 'success',
            etag: result.etag,
            lastModified: result.lastModified,
            publisherRefreshIntervalMs: result.publisherRefreshIntervalMs,
            httpStatus: result.httpStatus,
            durationMs,
            feedName: result.feed.title,
            siteUrl,
            faviconUrl: resolveFeedFaviconUrl(result.feed.faviconUrl, siteUrl),
            entries,
        } satisfies RefreshProcessorResult;
    });

    return Effect.fnUntraced(function* (input) {
        const startedAt = yield* Clock.currentTimeMillis;
        const elapsed = Clock.currentTimeMillis.pipe(
            Effect.map((now) => Math.max(0, now - startedAt)),
        );
        return yield* refresh(input, elapsed).pipe(
            Effect.catchCause(
                (cause): Effect.Effect<RefreshProcessorResult> => {
                    if (Cause.hasInterruptsOnly(cause)) return Effect.interrupt;
                    const error = Cause.squash(cause);
                    return elapsed.pipe(
                        Effect.flatMap((durationMs) => {
                            const failure = classifiedFailure(
                                error,
                                durationMs,
                            );
                            return failure.markGone === true ||
                                isHtmlPage(error)
                                ? findMovedFeed(input).pipe(
                                      Effect.map((movedToUrl) => ({
                                          ...failure,
                                          movedToUrl,
                                      })),
                                  )
                                : Effect.succeed(failure);
                        }),
                    );
                },
            ),
        );
    });
};

const alreadyExists = (error: unknown) =>
    error instanceof Error && /already.exists/u.test(error.message);

/**
 * Starts refresh workflow instances. An existing ID means the refresh
 * already started, which is what the caller wants.
 */
export const startRefreshes =
    (workflow: Pick<Workflow<RefreshTarget>, 'create'>) =>
    (refreshes: readonly RefreshStart[]) =>
        Effect.forEach(
            refreshes,
            ({ id, target }) =>
                Effect.tryPromise({
                    try: async (): Promise<number> => {
                        try {
                            await workflow.create({
                                id,
                                params: target,
                                retention: {
                                    successRetention: '1 day',
                                    errorRetention: '7 days',
                                },
                            });
                            return 1;
                        } catch (error) {
                            if (alreadyExists(error)) return 0;
                            throw error;
                        }
                    },
                    catch: (cause) => new RefreshUnavailable({ cause }),
                }),
            { concurrency: 10 },
        ).pipe(
            Effect.map((created) => ({
                started: created.reduce((sum, n) => sum + n, 0),
            })),
        );

const refreshOptions = (env: Env) =>
    Effect.try({
        try: () => {
            const favicon = faviconRefreshEnabled(env)
                ? makeFaviconRuntime(env).orchestrator
                : null;
            return {
                start: startRefreshes(env.FEED_REFRESH_WORKFLOW),
                processor: makeRefreshProcessor(),
                ...(favicon !== null && {
                    scheduleFavicon: (feedId: number) =>
                        Effect.tryPromise({
                            try: () => favicon.scheduleFeed(feedId),
                            catch: (cause) => cause,
                        }),
                }),
            };
        },
        catch: (cause) => new RefreshUnavailable({ cause }),
    });

/** The refresh configuration and service of `env`; needs `Database`. */
export const refreshLayer = (env: Env) =>
    Layer.merge(
        Layer.effect(
            RefreshConfig,
            Effect.try({
                try: () => parseRefreshRuntimeConfig(env),
                catch: (cause) => new RefreshUnavailable({ cause }),
            }),
        ),
        Layer.unwrap(refreshOptions(env).pipe(Effect.map(Refresh.layer))),
    );
