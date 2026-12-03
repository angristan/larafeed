-- Favicon refreshes run as Cloudflare Workflow instances now. Their jobs and
-- outbox messages are history: deleting a job deletes its outbox messages.
-- The jobs and outbox_messages tables stay; nothing writes to them anymore.
DROP INDEX jobs_favicon_refresh_active_feed;
DELETE FROM jobs WHERE kind = 'favicon_refresh';
DELETE FROM outbox_messages WHERE topic = 'favicon-refresh';
