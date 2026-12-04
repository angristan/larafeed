-- OPML imports run as a Workflow: its step retries an item, so D1 no longer
-- caps attempts and no item is ever `queued`. The rebuilt table drops
-- `queued` from the states and the attempt_count <= max_attempts check, and
-- makes max_attempts nullable so the Worker can stop writing it. The next
-- migration drops max_attempts once no running Worker writes it.

CREATE TABLE opml_import_items_new (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
    import_id INTEGER NOT NULL,
    user_id INTEGER NOT NULL,
    position INTEGER NOT NULL CHECK (position >= 0),
    operation_id TEXT NOT NULL UNIQUE CHECK (length(operation_id) > 0),
    title TEXT,
    custom_title TEXT CHECK (custom_title IS NULL OR length(custom_title) <= 255),
    feed_url TEXT NOT NULL CHECK (length(feed_url) > 0),
    normalized_feed_url TEXT NOT NULL CHECK (length(normalized_feed_url) > 0),
    site_url TEXT,
    category_path_json TEXT NOT NULL DEFAULT '[]' CHECK (json_valid(category_path_json)),
    state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'succeeded', 'failed', 'skipped')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER,
    feed_id INTEGER REFERENCES feeds(id) ON DELETE SET NULL,
    category_id INTEGER,
    error_class TEXT,
    error_message TEXT,
    started_at INTEGER CHECK (started_at IS NULL OR started_at >= 0),
    completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    FOREIGN KEY (import_id, user_id)
        REFERENCES opml_imports(id, user_id) ON DELETE CASCADE,
    FOREIGN KEY (user_id, category_id)
        REFERENCES subscription_categories(user_id, id) ON DELETE NO ACTION,
    UNIQUE (import_id, position),
    -- Parsing keeps the first occurrence, including its category path, so item
    -- scheduling is deterministic even when an OPML file repeats a feed URL.
    UNIQUE (import_id, normalized_feed_url)
) STRICT;

INSERT INTO opml_import_items_new (
    id, import_id, user_id, position, operation_id, title, custom_title,
    feed_url, normalized_feed_url, site_url, category_path_json, state,
    attempt_count, max_attempts, feed_id, category_id, error_class,
    error_message, started_at, completed_at, created_at, updated_at
)
SELECT
    id, import_id, user_id, position, operation_id, title, custom_title,
    feed_url, normalized_feed_url, site_url, category_path_json,
    CASE state WHEN 'queued' THEN 'pending' ELSE state END,
    attempt_count, max_attempts, feed_id, category_id, error_class,
    error_message, started_at, completed_at, created_at, updated_at
FROM opml_import_items;

DROP TABLE opml_import_items;
ALTER TABLE opml_import_items_new RENAME TO opml_import_items;

CREATE INDEX opml_import_items_progress
    ON opml_import_items(import_id, state, position, id);
CREATE INDEX opml_import_items_retry
    ON opml_import_items(import_id, updated_at, id) WHERE state = 'failed';
