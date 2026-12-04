import { Effect, Schema } from 'effect';

import { lines, shortDate } from './format';
import { described, SafeId, toolInput } from './schema';
import {
    iso,
    jsonResult,
    readOnly,
    runTool,
    type ToolContext,
    ToolInputError,
    textResult,
    writeScopes,
    writes,
} from './tool';

const FeedHealthInput = toolInput(
    Schema.Struct({
        all: described(Schema.Boolean, 'Include healthy feeds.'),
    }),
);

const SubscribeInput = toolInput(
    Schema.Struct({
        url: Schema.String.check(
            Schema.isTrimmed(),
            Schema.isLengthBetween(1, 2_048),
        ).annotate({ description: 'Feed or website URL.' }),
        categoryId: Schema.optionalKey(SafeId),
        categoryName: described(
            Schema.String.check(
                Schema.isTrimmed(),
                Schema.isLengthBetween(1, 255),
            ),
            'New category. Pass exactly one of categoryId or categoryName.',
        ),
    }),
);

const FeedInput = toolInput(Schema.Struct({ feedId: SafeId }));

export const registerListSubscriptions = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { reader } = services;
    server.registerTool(
        'list_subscriptions',
        {
            description: 'Categories, feeds, and unread counts.',
            annotations: readOnly,
        },
        () =>
            runTool(
                'list_subscriptions',
                Effect.gen(function* () {
                    const [counts, categories, feeds] = yield* Effect.all([
                        reader.getCounts(userId),
                        reader.listCategories(userId),
                        reader.listSubscriptions(userId),
                    ]);
                    const grouped = categories.categories.map((category) => ({
                        id: category.id,
                        name: category.name,
                        feeds: feeds.subscriptions
                            .filter((feed) => feed.categoryId === category.id)
                            .map((feed) => ({
                                feedId: feed.feedId,
                                name: feed.customFeedName ?? feed.feedName,
                                unread: feed.unreadCount,
                                total: feed.totalCount,
                            })),
                    }));
                    return textResult(
                        lines(
                            `unread ${counts.unread} · starred ${counts.starred} · total ${counts.total}`,
                            ...grouped.flatMap((category) => [
                                `## ${category.name} (category ${category.id})`,
                                ...category.feeds.map(
                                    (feed) =>
                                        `${feed.feedId} · ${feed.name} · ${feed.unread}/${feed.total} unread`,
                                ),
                            ]),
                        ),
                        {
                            counts: {
                                unread: counts.unread,
                                starred: counts.starred,
                                total: counts.total,
                            },
                            categories: grouped,
                        },
                    );
                }),
            ),
    );
};

export const registerFeedHealth = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { subscriptions } = services;
    server.registerTool(
        'feed_health',
        {
            description:
                'Feeds that fail to refresh or are gone, with the last error and last success.',
            inputSchema: FeedHealthInput,
            annotations: readOnly,
        },
        (input) =>
            runTool(
                'feed_health',
                subscriptions.list(userId).pipe(
                    Effect.map(({ subscriptions: all }) => {
                        const feeds = all.map((feed) => ({
                            feedId: feed.feedId,
                            name: feed.customFeedName ?? feed.feedName,
                            category: feed.categoryName,
                            feedUrl: feed.feedUrl,
                            siteUrl: feed.siteUrl,
                            status: feed.isGone
                                ? 'gone'
                                : feed.consecutiveFailures > 0
                                  ? 'failing'
                                  : 'ok',
                            consecutiveFailures: feed.consecutiveFailures,
                            movedToUrl: feed.movedToUrl,
                            lastError:
                                feed.lastErrorMessage ?? feed.lastErrorClass,
                            lastAttemptAt: feed.lastAttemptAt,
                            lastSuccessAt: feed.lastSuccessfulRefreshAt,
                        }));
                        const shown =
                            input.all === true
                                ? feeds
                                : feeds.filter((feed) => feed.status !== 'ok');
                        const failing = feeds.filter(
                            (feed) => feed.status === 'failing',
                        ).length;
                        const gone = feeds.filter(
                            (feed) => feed.status === 'gone',
                        ).length;
                        return textResult(
                            lines(
                                `${feeds.length} feeds · ${failing} failing · ${gone} gone`,
                                ...shown.map(
                                    (feed) =>
                                        `${feed.feedId} · ${feed.name} · ${feed.status}${feed.consecutiveFailures > 0 ? ` (${feed.consecutiveFailures} failures)` : ''} · last success ${shortDate(feed.lastSuccessAt)}${feed.lastError === null ? '' : ` · ${feed.lastError}`}${feed.movedToUrl === null ? '' : ` · moved to ${feed.movedToUrl}`}`,
                                ),
                            ),
                            {
                                totalFeeds: feeds.length,
                                failing,
                                gone,
                                feeds: shown.map((feed) => ({
                                    ...feed,
                                    lastAttemptAt: iso(feed.lastAttemptAt),
                                    lastSuccessAt: iso(feed.lastSuccessAt),
                                })),
                            },
                        );
                    }),
                ),
            ),
    );
};

export const registerSubscribe = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { subscriptions } = services;
    server.registerTool(
        'subscribe',
        {
            description:
                'Subscribes to a feed or website URL. If a site has several feeds, returns them; call again with one.',
            inputSchema: SubscribeInput,
            annotations: {
                ...writes,
                // Larafeed fetches the URL to discover the feed.
                openWorldHint: true,
            },
            scopeChallenge: writeScopes,
        },
        (input) =>
            runTool(
                'subscribe',
                Effect.gen(function* () {
                    if (
                        (input.categoryId === undefined) ===
                        (input.categoryName === undefined)
                    ) {
                        return yield* new ToolInputError({
                            message:
                                'Pass exactly one of categoryId (existing) or categoryName (new). list_subscriptions shows category IDs.',
                        });
                    }
                    yield* subscriptions.limitFeedAdd(userId);
                    const result = yield* subscriptions.createSubscription(
                        userId,
                        {
                            feedUrl: input.url,
                            ...(input.categoryId === undefined
                                ? {}
                                : { categoryId: input.categoryId }),
                            ...(input.categoryName === undefined
                                ? {}
                                : { categoryName: input.categoryName }),
                        },
                    );
                    if (result.kind === 'selection_required') {
                        return jsonResult({
                            status: 'choose_feed',
                            message:
                                'This website offers several feeds. Ask the user which one to follow, then call subscribe with its feedUrl.',
                            candidates: result.candidates.map((candidate) => ({
                                title: candidate.title,
                                feedUrl: candidate.feedUrl,
                                siteUrl: candidate.siteUrl,
                            })),
                        });
                    }
                    const subscription = result.subscription;
                    return jsonResult({
                        status: result.createdSubscription
                            ? 'subscribed'
                            : 'already_subscribed',
                        feedId: subscription.feedId,
                        name:
                            subscription.customFeedName ??
                            subscription.feedName,
                        feedUrl: subscription.feedUrl,
                        categoryId: subscription.categoryId,
                        category: subscription.categoryName,
                        entries: subscription.entryCount,
                    });
                }),
            ),
    );
};

export const registerUnsubscribe = ({
    server,
    services,
    userId,
}: ToolContext): void => {
    const { subscriptions } = services;
    server.registerTool(
        'unsubscribe',
        {
            description:
                'Removes a subscription and its read and starred state.',
            inputSchema: FeedInput,
            annotations: { ...writes, destructiveHint: true },
            scopeChallenge: writeScopes,
        },
        (input) =>
            runTool(
                'unsubscribe',
                subscriptions.unsubscribe(userId, input.feedId).pipe(
                    Effect.as(
                        jsonResult({
                            feedId: input.feedId,
                            unsubscribed: true,
                        }),
                    ),
                ),
            ),
    );
};
