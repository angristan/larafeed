-- Feed refreshes, OPML imports and favicon refreshes run as Cloudflare
-- Workflows, so nothing uses the jobs and outbox_messages tables. Three tables
-- point at jobs through a job_id column that is always NULL now. SQLite cannot
-- drop a column with a foreign key or a UNIQUE constraint, so each table is
-- copied into a new one without job_id.

CREATE TABLE feed_refreshes_new (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
    feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    refreshed_at INTEGER NOT NULL CHECK (refreshed_at >= 0),
    was_successful INTEGER NOT NULL CHECK (was_successful IN (0, 1)),
    was_not_modified INTEGER NOT NULL DEFAULT 0 CHECK (was_not_modified IN (0, 1)),
    http_status INTEGER CHECK (http_status IS NULL OR http_status BETWEEN 100 AND 599),
    entries_seen INTEGER NOT NULL DEFAULT 0 CHECK (entries_seen >= 0),
    entries_created INTEGER NOT NULL DEFAULT 0 CHECK (entries_created >= 0),
    entries_updated INTEGER NOT NULL DEFAULT 0 CHECK (entries_updated >= 0),
    duration_ms INTEGER CHECK (duration_ms IS NULL OR duration_ms >= 0),
    error_class TEXT,
    error_message TEXT,
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    CHECK (was_not_modified = 0 OR was_successful = 1)
) STRICT;

INSERT INTO feed_refreshes_new (
    id, feed_id, refreshed_at, was_successful, was_not_modified, http_status,
    entries_seen, entries_created, entries_updated, duration_ms, error_class,
    error_message, created_at
)
SELECT
    id, feed_id, refreshed_at, was_successful, was_not_modified, http_status,
    entries_seen, entries_created, entries_updated, duration_ms, error_class,
    error_message, created_at
FROM feed_refreshes;

DROP TABLE feed_refreshes;
ALTER TABLE feed_refreshes_new RENAME TO feed_refreshes;

CREATE INDEX feed_refreshes_feed_time
    ON feed_refreshes(feed_id, refreshed_at DESC, id DESC);
CREATE INDEX feed_refreshes_time
    ON feed_refreshes(refreshed_at, id);

CREATE TABLE entry_summaries_new (
    id INTEGER PRIMARY KEY CHECK (id BETWEEN 1 AND 9007199254740991),
    entry_id INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,
    requested_by_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
    content_hash BLOB NOT NULL CHECK (length(content_hash) = 32),
    model TEXT NOT NULL CHECK (length(trim(model)) > 0),
    prompt_version TEXT NOT NULL CHECK (length(trim(prompt_version)) > 0),
    summary_html TEXT NOT NULL CHECK (length(summary_html) > 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    UNIQUE (entry_id, content_hash, model, prompt_version)
) STRICT;

INSERT INTO entry_summaries_new (
    id, entry_id, requested_by_user_id, content_hash, model, prompt_version,
    summary_html, created_at, updated_at
)
SELECT
    id, entry_id, requested_by_user_id, content_hash, model, prompt_version,
    summary_html, created_at, updated_at
FROM entry_summaries;

DROP TABLE entry_summaries;
ALTER TABLE entry_summaries_new RENAME TO entry_summaries;

CREATE INDEX entry_summaries_requester
    ON entry_summaries(requested_by_user_id, created_at DESC, id DESC)
    WHERE requested_by_user_id IS NOT NULL;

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
    state TEXT NOT NULL CHECK (state IN ('pending', 'queued', 'running', 'succeeded', 'failed', 'skipped')),
    attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
    max_attempts INTEGER NOT NULL CHECK (max_attempts > 0),
    feed_id INTEGER REFERENCES feeds(id) ON DELETE SET NULL,
    category_id INTEGER,
    error_class TEXT,
    error_message TEXT,
    started_at INTEGER CHECK (started_at IS NULL OR started_at >= 0),
    completed_at INTEGER CHECK (completed_at IS NULL OR completed_at >= 0),
    created_at INTEGER NOT NULL CHECK (created_at >= 0),
    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
    CHECK (attempt_count <= max_attempts),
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
    feed_url, normalized_feed_url, site_url, category_path_json, state,
    attempt_count, max_attempts, feed_id, category_id, error_class,
    error_message, started_at, completed_at, created_at, updated_at
FROM opml_import_items;

DROP TABLE opml_import_items;
ALTER TABLE opml_import_items_new RENAME TO opml_import_items;

CREATE INDEX opml_import_items_progress
    ON opml_import_items(import_id, state, position, id);
CREATE INDEX opml_import_items_retry
    ON opml_import_items(import_id, updated_at, id) WHERE state = 'failed';

DROP TABLE outbox_messages;
DROP TABLE jobs;
