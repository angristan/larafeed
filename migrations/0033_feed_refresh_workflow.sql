-- Feed refreshes run as Cloudflare Workflow instances now. Their jobs and
-- outbox messages are history: deleting a job deletes its outbox messages
-- and clears feed_refreshes.job_id.
DROP INDEX jobs_feed_refresh_active_feed;
DROP INDEX jobs_feed_refresh_reconcile;
DELETE FROM jobs WHERE kind = 'feed_refresh';
DELETE FROM outbox_messages WHERE topic = 'feed-refresh';
