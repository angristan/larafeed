-- Unread counts read every entry_interactions row of a subscription. With
-- read_override and filtered_at in the index, they no longer look up each
-- row in the table, which matters for libraries with many overrides.
DROP INDEX entry_interactions_subscription;
CREATE INDEX entry_interactions_subscription
    ON entry_interactions(user_id, feed_id, entry_id, read_override, filtered_at);

-- The unread overrides index must cover its query too: otherwise the
-- planner prefers the covering index above and reads every interaction
-- row of the user instead of only the unread overrides.
DROP INDEX entry_interactions_unread;
CREATE INDEX entry_interactions_unread
    ON entry_interactions(user_id, entry_id, feed_id, filtered_at)
    WHERE read_override = 0;
