-- Read state becomes one timestamp per entry: entry_interactions.read_at.
--
-- Before, an entry was read when its interaction row had read_override = 1,
-- or when it had no override and its ID was at or below the subscription's
-- read_through_entry_id watermark. The watermark, the override, and the
-- read_through_count counter are removed.
--
-- Conversion of each (user, entry) pair:
-- - read_override = 1: read_at = read_changed_at.
-- - read_override = 0: unread, read_at = NULL.
-- - no override and entry ID <= watermark: read. The watermark did not keep
--   when it moved, so read_at is the subscription's updated_at, which is set
--   by every watermark move and so is never before the last one. MAX() with
--   the entry's created_at keeps read_at after the entry existed.
-- - otherwise unread.
--
-- read_through_entry_id is part of a foreign key, so feed_subscriptions is
-- rebuilt. Dropping it would cascade to its child tables, so the children
-- are copied out first and copied back after.
PRAGMA defer_foreign_keys = ON;

CREATE TABLE feed_subscriptions_old AS SELECT * FROM feed_subscriptions;
CREATE TABLE entry_interactions_old AS SELECT * FROM entry_interactions;
CREATE TABLE chart_daily_activity_old AS SELECT * FROM chart_daily_activity;

DROP TRIGGER entries_count_insert;
DROP TRIGGER entries_count_delete;
DROP TABLE entry_interactions;
DROP TABLE chart_daily_activity;
DROP TABLE feed_subscriptions;

CREATE TABLE feed_subscriptions (
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    category_id INTEGER NOT NULL,
    custom_feed_name TEXT,
    filter_rules_json TEXT CHECK (filter_rules_json IS NULL OR json_valid(filter_rules_json)),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    filter_revision INTEGER NOT NULL DEFAULT 0 CHECK (filter_revision >= 0),
    dismissed_moved_url TEXT
        CHECK (dismissed_moved_url IS NULL OR length(dismissed_moved_url) BETWEEN 1 AND 2048),
    PRIMARY KEY (user_id, feed_id),
    FOREIGN KEY (user_id, category_id)
        REFERENCES subscription_categories(user_id, id)
        ON DELETE NO ACTION
) STRICT;

INSERT INTO feed_subscriptions (
    user_id, feed_id, category_id, custom_feed_name, filter_rules_json,
    created_at, updated_at, filter_revision, dismissed_moved_url
)
SELECT user_id, feed_id, category_id, custom_feed_name, filter_rules_json,
    created_at, updated_at, filter_revision, dismissed_moved_url
FROM feed_subscriptions_old;

CREATE INDEX feed_subscriptions_feed
    ON feed_subscriptions(feed_id, user_id);
CREATE INDEX feed_subscriptions_user_category
    ON feed_subscriptions(user_id, category_id, feed_id);

CREATE TABLE entry_interactions (
    user_id INTEGER NOT NULL,
    feed_id INTEGER NOT NULL,
    entry_id INTEGER NOT NULL,
    read_at INTEGER CHECK (read_at IS NULL OR read_at >= 0),
    starred_at INTEGER CHECK (starred_at IS NULL OR starred_at >= 0),
    archived_at INTEGER CHECK (archived_at IS NULL OR archived_at >= 0),
    filtered_at INTEGER CHECK (filtered_at IS NULL OR filtered_at >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY (user_id, entry_id),
    FOREIGN KEY (user_id, feed_id)
        REFERENCES feed_subscriptions(user_id, feed_id) ON DELETE CASCADE,
    FOREIGN KEY (feed_id, entry_id)
        REFERENCES entries(feed_id, id) ON DELETE CASCADE
) STRICT;

INSERT INTO entry_interactions (
    user_id, feed_id, entry_id, read_at, starred_at, archived_at,
    filtered_at, created_at, updated_at
)
SELECT ei.user_id, ei.feed_id, ei.entry_id,
    CASE
        WHEN ei.read_override = 1 THEN ei.read_changed_at
        WHEN ei.read_override = 0 THEN NULL
        WHEN ei.entry_id <= fs.read_through_entry_id
            THEN MAX(e.created_at, fs.updated_at)
    END,
    ei.starred_at, ei.archived_at, ei.filtered_at, ei.created_at, ei.updated_at
FROM entry_interactions_old ei
JOIN feed_subscriptions_old fs
    ON fs.user_id = ei.user_id AND fs.feed_id = ei.feed_id
JOIN entries e ON e.id = ei.entry_id;

-- Entries read by the watermark alone had no row.
INSERT INTO entry_interactions (
    user_id, feed_id, entry_id, read_at, created_at, updated_at
)
SELECT fs.user_id, fs.feed_id, e.id,
    MAX(e.created_at, fs.updated_at),
    MAX(e.created_at, fs.updated_at),
    MAX(e.created_at, fs.updated_at)
FROM feed_subscriptions_old fs
JOIN entries e ON e.feed_id = fs.feed_id AND e.id <= fs.read_through_entry_id
WHERE NOT EXISTS (
    SELECT 1 FROM entry_interactions_old ei
    WHERE ei.user_id = fs.user_id AND ei.entry_id = e.id
);

-- Rows that only said "unread" no longer carry any state.
DELETE FROM entry_interactions
WHERE read_at IS NULL AND starred_at IS NULL
    AND archived_at IS NULL AND filtered_at IS NULL;

-- read_at and filtered_at make this index cover the unread counts, which
-- read every interaction row of the user's subscriptions.
CREATE INDEX entry_interactions_subscription
    ON entry_interactions(user_id, feed_id, entry_id, read_at, filtered_at);
CREATE INDEX entry_interactions_starred
    ON entry_interactions(user_id, starred_at DESC, entry_id DESC)
    WHERE starred_at IS NOT NULL;
CREATE INDEX entry_interactions_archived
    ON entry_interactions(user_id, archived_at DESC, entry_id DESC)
    WHERE archived_at IS NOT NULL;

CREATE TABLE chart_daily_activity (
    user_id INTEGER NOT NULL,
    feed_id INTEGER NOT NULL,
    day_start INTEGER NOT NULL CHECK (day_start >= 0),
    marked_read_count INTEGER NOT NULL DEFAULT 0 CHECK (marked_read_count >= 0),
    marked_unread_count INTEGER NOT NULL DEFAULT 0 CHECK (marked_unread_count >= 0),
    saved_count INTEGER NOT NULL DEFAULT 0 CHECK (saved_count >= 0),
    unsaved_count INTEGER NOT NULL DEFAULT 0 CHECK (unsaved_count >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    PRIMARY KEY (user_id, feed_id, day_start),
    FOREIGN KEY (user_id, feed_id)
        REFERENCES feed_subscriptions(user_id, feed_id)
        ON DELETE CASCADE
) STRICT;

INSERT INTO chart_daily_activity SELECT * FROM chart_daily_activity_old;

CREATE INDEX chart_daily_activity_user_day
    ON chart_daily_activity(user_id, day_start, feed_id);

DROP TABLE feed_subscriptions_old;
DROP TABLE entry_interactions_old;
DROP TABLE chart_daily_activity_old;

-- feeds.entry_count stays: unread counts subtract the read rows from it.
CREATE TRIGGER entries_count_insert
AFTER INSERT ON entries
BEGIN
    UPDATE feeds SET entry_count = entry_count + 1 WHERE id = NEW.feed_id;
END;

CREATE TRIGGER entries_count_delete
AFTER DELETE ON entries
BEGIN
    UPDATE feeds SET entry_count = entry_count - 1 WHERE id = OLD.feed_id;
END;
