import { Schema } from 'effect';

export class SubscriptionConflict extends Schema.TaggedError<SubscriptionConflict>()(
    'SubscriptionConflict',
    {
        reason: Schema.Literals([
            'category_name_exists',
            'category_in_use',
            'already_subscribed',
            'same_feed',
            'filter_rebuild_too_large',
            'filter_rebuild_stale',
        ]),
    },
) {}

export class SubscriptionFeedError extends Schema.TaggedError<SubscriptionFeedError>()(
    'SubscriptionFeedError',
    {
        reason: Schema.Literals([
            'invalid_url',
            'unresolvable_host',
            'unsupported_feed',
            'feed_too_large',
            'upstream_rate_limited',
            'temporarily_unavailable',
        ]),
    },
) {}
