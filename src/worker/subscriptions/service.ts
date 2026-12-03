import {
    CategoryMutationResponse,
    SubscriptionCandidateSelectionResponse,
    SubscriptionCreatedResponse,
    SubscriptionFeedCandidate,
    type SubscriptionFilterRules,
    SubscriptionManagementResponse,
    SubscriptionMovedResponse,
    SubscriptionMutationResponse,
} from '@shared/schemas/subscriptions';
import { Clock, Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import {
    InvariantError,
    NotFound,
    RateLimited,
    StorageError,
    ValidationError,
} from '../errors';
import type { FeedRefreshError } from '../feeds/errors';
import { validateFeedUrl } from '../feeds/policy';
import type { FeedDiscoveryResult, FeedUpdatedResult } from '../feeds/service';
import {
    recordHandledFailure,
    safeErrorClass,
    spanNames,
} from '../observability';
import { prepareRefreshEntry } from '../refresh/entries';
import {
    DEFAULT_REFRESH_INTERVAL_MS,
    UNCHANGED_REFRESH_INTERVALS_MS,
} from '../refresh/types';
import { SubscriptionConflict, SubscriptionFeedError } from './errors';
import {
    compileFilterRules,
    matchesSubscriptionFilter,
    validateFilterRules,
} from './filter';
import { SubscriptionRepository } from './repository';

export const MAX_FILTER_REAPPLY_ENTRIES = 15_000;
// A complete 15,000-entry content rebuild needs at most 750 candidate reads.
// Including the snapshot, two subscription reads, and four commit statements,
// the service uses at most 757 of D1's 1,000 paid-invocation query allowance.
const FILTER_PAGE_SIZE_WITH_CONTENT = 20;
const FILTER_PAGE_SIZE_WITHOUT_CONTENT = 100;

export interface SubscriptionOptions {
    readonly discoverFeeds: (
        url: string,
    ) => Effect.Effect<FeedDiscoveryResult, FeedRefreshError>;
    /** Limits feed additions, which fetch remote URLs, per user. */
    readonly feedAddLimiter: RateLimit;
    readonly generateId?: () => Effect.Effect<number, unknown>;
    /**
     * Queues favicon discovery for a feed this request just created. Without it,
     * a new feed shows no icon until the next favicon Cron pass picks it up.
     * Omitted when favicon refresh is disabled.
     */
    readonly scheduleFavicon?: (feedId: number) => Promise<unknown>;
}

interface CreateSubscriptionInput {
    readonly feedUrl: string;
    readonly categoryId?: number;
    readonly categoryName?: string;
}

type CategoryChoice =
    | { readonly kind: 'existing'; readonly categoryId: number }
    | { readonly kind: 'new'; readonly categoryName: string };

const categoryChoice = (
    input: CreateSubscriptionInput,
): Effect.Effect<CategoryChoice, ValidationError> => {
    if (input.categoryId !== undefined && input.categoryName === undefined) {
        return Effect.succeed({
            kind: 'existing',
            categoryId: input.categoryId,
        });
    }
    if (input.categoryId === undefined && input.categoryName !== undefined) {
        return Effect.succeed({
            kind: 'new',
            categoryName: input.categoryName,
        });
    }
    return Effect.fail(new ValidationError());
};

/** Normalizes a user-supplied feed URL the same way for lookups and adds. */
const canonicalFeedUrl = (feedUrl: string): string | null => {
    const requestedUrl = /^[a-z][a-z\d+.-]*:\/\//iu.test(feedUrl)
        ? feedUrl
        : `https://${feedUrl}`;
    try {
        return validateFeedUrl(requestedUrl).href;
    } catch {
        return null;
    }
};

const sameRules = (
    left: SubscriptionFilterRules,
    right: SubscriptionFilterRules,
): boolean =>
    JSON.stringify(left.excludeTitle) === JSON.stringify(right.excludeTitle) &&
    JSON.stringify(left.excludeContent) ===
        JSON.stringify(right.excludeContent) &&
    JSON.stringify(left.excludeAuthor) === JSON.stringify(right.excludeAuthor);

const feedDiscoveryError = (cause: FeedRefreshError): SubscriptionFeedError => {
    switch (cause._tag) {
        case 'FeedPolicyError':
            return new SubscriptionFeedError({ reason: 'invalid_url' });
        case 'FeedParseError':
            return new SubscriptionFeedError({ reason: 'unsupported_feed' });
        case 'FeedSizeError':
            return new SubscriptionFeedError({ reason: 'feed_too_large' });
        case 'FeedTimeoutError':
        case 'FeedNetworkError':
            return new SubscriptionFeedError({
                reason: 'temporarily_unavailable',
            });
        case 'FeedHttpError':
            // Cloudflare uses HTTP 530 when it cannot resolve the origin host.
            if (cause.status === 530) {
                return new SubscriptionFeedError({
                    reason: 'unresolvable_host',
                });
            }
            if (cause.status === 429) {
                return new SubscriptionFeedError({
                    reason: 'upstream_rate_limited',
                });
            }
            return new SubscriptionFeedError({
                reason: cause.retryable
                    ? 'temporarily_unavailable'
                    : 'unsupported_feed',
            });
    }
};

const make = (options: SubscriptionOptions) =>
    Effect.gen(function* () {
        const repository = yield* SubscriptionRepository;
        const nextId =
            options.generateId ??
            (() =>
                generateSafeId().pipe(
                    Effect.mapError(
                        () =>
                            new InvariantError({
                                operation: 'subscriptions.generateId',
                            }),
                    ),
                ));

        const rebuildFilters = (
            userId: number,
            feedId: number,
            categoryId: number,
            customFeedName: string | null,
            rules: SubscriptionFilterRules,
        ) =>
            Effect.gen(function* () {
                const window = yield* repository.filterEntryWindow(
                    userId,
                    feedId,
                );
                if (window.total > MAX_FILTER_REAPPLY_ENTRIES) {
                    return yield* Effect.fail(
                        new SubscriptionConflict({
                            reason: 'filter_rebuild_too_large',
                        }),
                    );
                }
                const throughId = window.throughId ?? 0;
                const compiled = compileFilterRules(rules);
                const includeContent = rules.excludeContent.length > 0;
                const pageSize = includeContent
                    ? FILTER_PAGE_SIZE_WITH_CONTENT
                    : FILTER_PAGE_SIZE_WITHOUT_CONTENT;
                const matched: number[] = [];
                let cursor = 0;
                while (cursor < throughId) {
                    const candidates = yield* repository.listFilterCandidates(
                        userId,
                        feedId,
                        cursor,
                        throughId,
                        pageSize,
                        includeContent,
                    );
                    if (candidates.length === 0) break;
                    for (const candidate of candidates) {
                        if (matchesSubscriptionFilter(candidate, compiled)) {
                            matched.push(candidate.id);
                        }
                    }
                    cursor = candidates.at(-1)?.id ?? throughId;
                }
                yield* repository.updateSubscriptionWithFilterRebuild(
                    userId,
                    feedId,
                    categoryId,
                    customFeedName,
                    rules,
                    window.filterRevision,
                    throughId,
                    matched,
                );
            });

        const resolveCategoryId = (userId: number, choice: CategoryChoice) =>
            choice.kind === 'existing'
                ? Effect.succeed(choice.categoryId)
                : Effect.gen(function* () {
                      const category = yield* repository.findOrCreateCategory(
                          yield* nextId(),
                          userId,
                          choice.categoryName,
                      );
                      return category.id;
                  });

        const persistDiscovered = (
            userId: number,
            categoryId: number,
            discovered: FeedUpdatedResult,
            startedAt: number,
        ) =>
            Effect.gen(function* () {
                const entries = yield* Effect.forEach(
                    discovered.entries,
                    (entry) => prepareRefreshEntry(entry, []),
                ).pipe(
                    Effect.mapError(
                        () =>
                            new InvariantError({
                                operation: 'subscriptions.prepareEntries',
                            }),
                    ),
                );
                const completedAt = yield* Clock.currentTimeMillis;
                const feedUrl = discovered.finalUrl;
                const baseInterval =
                    entries.length === 0
                        ? UNCHANGED_REFRESH_INTERVALS_MS[0]
                        : DEFAULT_REFRESH_INTERVAL_MS;
                const refreshInterval = Math.max(
                    baseInterval,
                    discovered.publisherRefreshIntervalMs ?? 0,
                );
                return yield* repository.subscribeDiscovered({
                    feedUrl,
                    name: discovered.feed.title || feedUrl,
                    siteUrl: discovered.feed.siteUrl,
                    faviconUrl: discovered.feed.faviconUrl,
                    etag: discovered.etag,
                    lastModified: discovered.lastModified,
                    publisherRefreshIntervalMs:
                        discovered.publisherRefreshIntervalMs ?? null,
                    httpStatus: discovered.httpStatus,
                    durationMs: Math.max(0, completedAt - startedAt),
                    entries,
                    historyId: yield* nextId(),
                    categoryId,
                    userId,
                    now: completedAt,
                    nextRefreshAt: completedAt + refreshInterval,
                });
            });

        // The subscription is already committed, so a scheduling failure must not
        // fail the request. The favicon Cron still finds feeds that were never
        // refreshed (`favicon_updated_at IS NULL`) and recovers them.
        const scheduleNewFeedFavicon = (feedId: number) => {
            const schedule = options.scheduleFavicon;
            if (schedule === undefined) return Effect.void;
            return Effect.tryPromise(() => schedule(feedId)).pipe(
                Effect.asVoid,
                Effect.catch((error) =>
                    Effect.sync(() =>
                        recordHandledFailure(
                            spanNames.jobFailure,
                            {
                                'app.subsystem': 'favicon',
                                'app.feed.id': feedId,
                            },
                            {
                                // Effect wraps the rejection; report the original.
                                errorClass: safeErrorClass(error.cause),
                                stage: 'schedule_on_subscribe',
                                retryable: true,
                            },
                        ),
                    ),
                ),
            );
        };

        const createdResponse = (
            userId: number,
            outcome: {
                readonly feedId: number;
                readonly createdFeed: boolean;
                readonly createdSubscription: boolean;
            },
        ) =>
            Effect.gen(function* () {
                if (!outcome.createdSubscription) {
                    return yield* Effect.fail(
                        new SubscriptionConflict({
                            reason: 'already_subscribed',
                        }),
                    );
                }
                const subscription = yield* repository.findSubscription(
                    userId,
                    outcome.feedId,
                );
                return SubscriptionCreatedResponse.make({
                    kind: 'created',
                    subscription,
                    createdFeed: outcome.createdFeed,
                    createdSubscription: outcome.createdSubscription,
                });
            });

        const isSubscribed = (userId: number, feedId: number) =>
            repository
                .findSubscriptionSummary(userId, feedId)
                .pipe(Effect.map((summary) => summary !== null));
        const alreadySubscribed = (feedId: number) => ({
            kind: 'subscribed' as const,
            outcome: { feedId, createdFeed: false, createdSubscription: false },
        });

        const subscribe = (
            userId: number,
            input: CreateSubscriptionInput,
            onMultipleCandidates: 'ask' | 'first',
        ) =>
            Effect.gen(function* () {
                const canonicalRequestedUrl = canonicalFeedUrl(input.feedUrl);
                if (canonicalRequestedUrl === null) {
                    return yield* Effect.fail(
                        new SubscriptionFeedError({ reason: 'invalid_url' }),
                    );
                }

                const choice = yield* categoryChoice(input);
                const existingFeedId = yield* repository.findFeedByUrl(
                    canonicalRequestedUrl,
                );
                if (existingFeedId !== null) {
                    // Check before resolving the category, so re-adding a followed
                    // feed never creates an empty category.
                    if (yield* isSubscribed(userId, existingFeedId)) {
                        return alreadySubscribed(existingFeedId);
                    }
                    const categoryId = yield* resolveCategoryId(userId, choice);
                    return {
                        kind: 'subscribed' as const,
                        outcome: {
                            feedId: existingFeedId,
                            createdFeed: false,
                            createdSubscription:
                                yield* repository.subscribeExisting(
                                    userId,
                                    existingFeedId,
                                    categoryId,
                                ),
                        },
                    };
                }

                const startedAt = yield* Clock.currentTimeMillis;
                const discovery = yield* options
                    .discoverFeeds(canonicalRequestedUrl)
                    .pipe(Effect.mapError(feedDiscoveryError));
                if (
                    onMultipleCandidates === 'ask' &&
                    discovery.kind === 'website' &&
                    discovery.candidates.length > 1
                ) {
                    return {
                        kind: 'selection_required' as const,
                        response: SubscriptionCandidateSelectionResponse.make({
                            kind: 'selection_required',
                            candidates: discovery.candidates.map(
                                (candidate) => {
                                    const feedUrl = candidate.result.finalUrl;
                                    return SubscriptionFeedCandidate.make({
                                        title:
                                            candidate.result.feed.title ||
                                            feedUrl,
                                        feedUrl,
                                        siteUrl: candidate.result.feed.siteUrl,
                                        identicalTo:
                                            candidate.identicalFeedUrls,
                                    });
                                },
                            ),
                        }),
                    };
                }

                const discovered = discovery.candidates[0]?.result;
                if (discovered === undefined) {
                    return yield* Effect.fail(
                        new SubscriptionFeedError({
                            reason: 'unsupported_feed',
                        }),
                    );
                }
                // The requested URL may redirect to a feed the user already follows.
                const discoveredFeedId = yield* repository.findFeedByUrl(
                    discovered.finalUrl,
                );
                if (
                    discoveredFeedId !== null &&
                    (yield* isSubscribed(userId, discoveredFeedId))
                ) {
                    return alreadySubscribed(discoveredFeedId);
                }
                const categoryId = yield* resolveCategoryId(userId, choice);
                const outcome = yield* persistDiscovered(
                    userId,
                    categoryId,
                    discovered,
                    startedAt,
                );
                if (outcome.createdFeed) {
                    yield* scheduleNewFeedFavicon(outcome.feedId);
                }
                return { kind: 'subscribed' as const, outcome };
            });

        return {
            list: (userId: number) =>
                repository.listManagement(userId).pipe(
                    Effect.map(({ categories, subscriptions }) =>
                        SubscriptionManagementResponse.make({
                            categories,
                            subscriptions,
                        }),
                    ),
                ),

            createCategory: (userId: number, name: string) =>
                Effect.gen(function* () {
                    const category = yield* repository.createCategory(
                        yield* nextId(),
                        userId,
                        name,
                    );
                    return CategoryMutationResponse.make({ category });
                }),

            updateCategory: (
                userId: number,
                categoryId: number,
                name: string,
            ) =>
                repository
                    .updateCategory(userId, categoryId, name)
                    .pipe(
                        Effect.map((category) =>
                            CategoryMutationResponse.make({ category }),
                        ),
                    ),

            deleteCategory: (userId: number, categoryId: number) =>
                repository.deleteCategory(userId, categoryId),

            createSubscription: (
                userId: number,
                input: CreateSubscriptionInput,
            ) =>
                Effect.gen(function* () {
                    const result = yield* subscribe(userId, input, 'ask');
                    if (result.kind === 'selection_required') {
                        return result.response;
                    }
                    return yield* createdResponse(userId, result.outcome);
                }),

            /**
             * Subscribes without interactive candidate selection: when a website
             * advertises several feeds, the first one is used. Subscribing to a
             * feed the user already follows succeeds without a duplicate, so
             * protocol clients can retry safely.
             */
            subscribeFirstCandidate: (
                userId: number,
                input: CreateSubscriptionInput,
            ) =>
                subscribe(userId, input, 'first').pipe(
                    Effect.flatMap((result) =>
                        result.kind === 'subscribed'
                            ? Effect.succeed(result.outcome)
                            : Effect.fail(
                                  new SubscriptionFeedError({
                                      reason: 'unsupported_feed',
                                  }),
                              ),
                    ),
                ),

            /**
             * Finds the user's subscription by feed id, or by feed URL normalized
             * like {@link createSubscription} does. Null when not followed.
             */
            findSubscribedFeed: (
                userId: number,
                target:
                    | { readonly feedId: number }
                    | { readonly feedUrl: string },
            ) =>
                Effect.gen(function* () {
                    if ('feedId' in target) {
                        return yield* repository.findSubscriptionSummary(
                            userId,
                            target.feedId,
                        );
                    }
                    const canonical = canonicalFeedUrl(target.feedUrl);
                    if (canonical === null) return null;
                    const feedId = yield* repository.findFeedByUrl(canonical);
                    return feedId === null
                        ? null
                        : yield* repository.findSubscriptionSummary(
                              userId,
                              feedId,
                          );
                }),

            /**
             * Renames and/or moves a subscription without touching its filters.
             * `customFeedName: null` clears the custom name, as does a name equal
             * to the feed's own title, so publisher renames keep showing through.
             * An omitted field is left unchanged. A named category is created
             * when it does not exist.
             */
            editSubscription: (
                userId: number,
                feedId: number,
                input: {
                    readonly customFeedName?: string | null;
                    readonly categoryName?: string;
                },
            ) =>
                Effect.gen(function* () {
                    const current = yield* repository.findSubscriptionSummary(
                        userId,
                        feedId,
                    );
                    if (current === null) {
                        return yield* Effect.fail(new NotFound());
                    }
                    const categoryId =
                        input.categoryName === undefined
                            ? current.categoryId
                            : yield* resolveCategoryId(userId, {
                                  kind: 'new',
                                  categoryName: input.categoryName,
                              });
                    const requestedName =
                        input.customFeedName === undefined
                            ? current.customFeedName
                            : input.customFeedName?.trim() || null;
                    const customFeedName =
                        requestedName === current.feedName
                            ? null
                            : requestedName;
                    if (
                        categoryId === current.categoryId &&
                        customFeedName === current.customFeedName
                    ) {
                        return;
                    }
                    yield* repository.updateSubscription(
                        userId,
                        feedId,
                        categoryId,
                        customFeedName,
                    );
                }),

            updateSubscription: (
                userId: number,
                feedId: number,
                input: {
                    readonly categoryId: number;
                    readonly customFeedName: string | null;
                    readonly filterRules: SubscriptionFilterRules;
                },
            ) =>
                Effect.gen(function* () {
                    if (!validateFilterRules(input.filterRules)) {
                        return yield* Effect.fail(new ValidationError());
                    }
                    const current = yield* repository.findSubscription(
                        userId,
                        feedId,
                    );
                    const rulesChanged = !sameRules(
                        current.filterRules,
                        input.filterRules,
                    );
                    const customFeedName = input.customFeedName?.trim() || null;
                    if (rulesChanged) {
                        yield* rebuildFilters(
                            userId,
                            feedId,
                            input.categoryId,
                            customFeedName,
                            input.filterRules,
                        );
                    } else {
                        yield* repository.updateSubscription(
                            userId,
                            feedId,
                            input.categoryId,
                            customFeedName,
                        );
                    }
                    const subscription = yield* repository.findSubscription(
                        userId,
                        feedId,
                    );
                    return SubscriptionMutationResponse.make({ subscription });
                }),

            /**
             * Replaces a subscription with one to another feed URL, for a feed
             * that moved. A website URL with several feeds returns them for the
             * user to pick. The new subscription takes the old category, custom
             * name and filters, and the read, starred and archived state of
             * matching entries. Then the old subscription is removed.
             */
            moveSubscription: (
                userId: number,
                feedId: number,
                feedUrl: string,
            ) =>
                Effect.gen(function* () {
                    const old = yield* repository.findSubscription(
                        userId,
                        feedId,
                    );
                    const result = yield* subscribe(
                        userId,
                        { feedUrl, categoryId: old.categoryId },
                        'ask',
                    );
                    if (result.kind === 'selection_required') {
                        return result.response;
                    }
                    const { outcome } = result;
                    if (outcome.feedId === feedId) {
                        return yield* Effect.fail(
                            new SubscriptionConflict({ reason: 'same_feed' }),
                        );
                    }
                    // An existing subscription to the new feed keeps its own
                    // settings; the user chose them.
                    if (outcome.createdSubscription) {
                        const hasRules =
                            old.filterRules.excludeTitle.length > 0 ||
                            old.filterRules.excludeContent.length > 0 ||
                            old.filterRules.excludeAuthor.length > 0;
                        if (hasRules) {
                            yield* rebuildFilters(
                                userId,
                                outcome.feedId,
                                old.categoryId,
                                old.customFeedName,
                                old.filterRules,
                            );
                        } else if (old.customFeedName !== null) {
                            yield* repository.updateSubscription(
                                userId,
                                outcome.feedId,
                                old.categoryId,
                                old.customFeedName,
                            );
                        }
                    }
                    const { keptOldSubscription } =
                        yield* repository.moveSubscriptionState({
                            userId,
                            oldFeedId: feedId,
                            newFeedId: outcome.feedId,
                            // Articles the old feed never delivered, but that are
                            // older than its last successful refresh, would only
                            // flood the new subscription as unread.
                            readUnmatchedPublishedThrough:
                                outcome.createdSubscription
                                    ? old.lastSuccessfulRefreshAt
                                    : null,
                        });
                    return SubscriptionMovedResponse.make({
                        kind: 'moved',
                        subscription: yield* repository.findSubscription(
                            userId,
                            outcome.feedId,
                        ),
                        keptOldSubscription,
                    });
                }),

            dismissMovedFeed: (
                userId: number,
                feedId: number,
                movedToUrl: string,
            ) =>
                Effect.gen(function* () {
                    yield* repository.dismissMovedFeed(
                        userId,
                        feedId,
                        movedToUrl,
                    );
                    return SubscriptionMutationResponse.make({
                        subscription: yield* repository.findSubscription(
                            userId,
                            feedId,
                        ),
                    });
                }),

            unsubscribe: (userId: number, feedId: number) =>
                repository.unsubscribe(userId, feedId),

            limitFeedAdd: (userId: number) =>
                Effect.tryPromise({
                    try: () =>
                        options.feedAddLimiter.limit({
                            key: `subscription-add:${userId}`,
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

export class Subscriptions extends Context.Service<Subscriptions>()(
    'larafeed/Subscriptions',
    { make },
) {
    /** The service with its repository; it still needs the Database. */
    static readonly layer = (options: SubscriptionOptions) =>
        Layer.effect(Subscriptions, make(options)).pipe(
            Layer.provide(SubscriptionRepository.layer),
        );
}

export type SubscriptionService = Subscriptions['Service'];
