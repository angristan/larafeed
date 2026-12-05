import {
    CategoryMutationResponse,
    type SubscriptionFilterRules,
    SubscriptionManagementResponse,
    SubscriptionMovedResponse,
    SubscriptionMutationResponse,
} from '@shared/schemas/subscriptions';
import { Context, Effect, Layer } from 'effect';

import { generateSafeId } from '../auth/crypto';
import {
    InvariantError,
    NotFound,
    RateLimited,
    StorageError,
    ValidationError,
} from '../errors';
import { SubscriptionConflict } from './errors';
import { makeFilterRebuild } from './filter-rebuild';
import { sameRules, validateFilterRules } from './filter-rules';
import { SubscriptionRepository } from './repository';
import { makeSubscribe, type SubscriptionOptions } from './subscribe';

export { MAX_FILTER_REAPPLY_ENTRIES } from './filter-rebuild';
export type { SubscriptionOptions } from './subscribe';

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

        const { rebuildFilters } = yield* makeFilterRebuild;
        const {
            resolveCategoryId,
            subscribe,
            createSubscription,
            subscribeFirstCandidate,
            findSubscribedFeed,
        } = yield* makeSubscribe(options, nextId);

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

            createSubscription,
            subscribeFirstCandidate,
            findSubscribedFeed,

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
