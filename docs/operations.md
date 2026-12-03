# Operations

D1 is authoritative for users, reader data, sessions, imports, summaries, feed schedules, favicon jobs, and outbox messages. Workflow instances and Queue messages carry only IDs. They provide execution and delivery, not durable history.

## Routine commands

```bash
bun run validate          # full local validation and deployment dry runs
bun run validate:release  # canonical gate, including production-shaped D1 validation
bun run deploy:check      # portable deployment dry run
bun run deploy            # checked migration and deployment of the portable environment
```

The named maintainer environment uses the matching `:production` scripts. Each deployment script runs this fixed sequence:

```text
build -> deployment dry run -> remote D1 migration -> deploy the same build output
```

The Vite build selects the environment and writes the flattened deployment configuration. The dry run and final config-less Wrangler command use that generated artifact. Nothing rebuilds between the dry run and deployment.

Cloudflare Workers Builds watches `main` and deploys production automatically. Keep its two fields in step with this repository:

| Field | Value |
| --- | --- |
| Build command | `bun run build:production` |
| Deploy command | `bun run d1:migrate:production && bun run deploy:artifact` |

Workers Builds installs dependencies before running the build command, using the package manager named in `packageManager` (`bun@1.3.14`) and the matching `bun.lock`. Leave `BUN_VERSION` and `NODE_VERSION` unset: they override the pinned toolchain.

Workers Builds reads none of `build.command`, `build.cwd`, or `watch_dir` from `wrangler.jsonc`. The dashboard fields are the whole build configuration there, so a command that works locally proves nothing about the build.

Validation belongs to CI, not to the deploy. `.github/workflows/tests.yml` runs `bun run validate:release` for every pull request, browser tests included. Running it again inside the build added a Chromium download to each production deploy and held the deploy on any browser test failure. The deploy command here runs only the remote migration and the deployment of the artifact the build step produced, in that order, with nothing rebuilding in between.

Local manual releases keep using `bun run release:production`, which validates before it deploys.

Only one deployer may own production. When Workers Builds is enabled, do not run a manual `deploy:production` for a commit that also triggered a build: two deployments racing for the same Worker produced an asset set that did not match the served HTML, and every open tab failed to import its next chunk.

D1 migrations are forward-only. Apply a corrective migration instead of editing an applied migration. Use expand/contract changes: deploy a backward-compatible schema expansion before code depends on it, and remove old columns or behavior only after all live Worker versions no longer use them.

## Health checks

- `GET /up` returns plain-text `OK` when routing and the Worker are alive.
- `GET /api/health` checks D1 and returns a sanitized `503` when it is unavailable.

## Rollout controls

| Variable | Effect when disabled |
| --- | --- |
| `REFRESH_SCHEDULER_ENABLED` | Stops the Cron from starting scheduled refreshes. Manual refreshes still start. |
| `OPML_IMPORT_ENABLED` | Rejects new imports. Existing imports remain durable. |
| `FAVICON_REFRESH_ENABLED` | Stops new favicon work and asset cleanup. |
| `IMAGES_ENABLED` | Rejects article and favicon transformations. |
| `AI_SUMMARY_ENABLED` | Stops provider calls. Cached summaries remain readable. |

`REFRESH_DUE_LIMIT` controls how many due feeds each Cron run starts and must stay between 1 and 100. Pausing a Queue consumer is separate from disabling its producer.

## Background jobs

Feed refreshes run as a Workflow, one instance per refresh. Each Cron run starts an instance for every due feed, with the ID `refresh-<feedId>-<nextRefreshAt>-<hour>`: the same due feed gets the same ID until it has been due for another hour, so a failed instance is tried again an hour later. A manual refresh starts `refresh-manual-<feedId>-<key>`. Starting an ID that already exists does nothing.

```text
Cron or request
  -> Workflow instance { feedId, slot = next_refresh_at }
  -> step "refresh feed": fetch, then one D1 batch
     that applies only while next_refresh_at = slot
  -> step "schedule favicon"
```

The D1 batch moves `next_refresh_at` last, so a refresh that runs twice, or races another instance for the same slot, stores its result once. The step retries D1 and runtime errors 3 times with exponential backoff from 30 seconds. A failed fetch is not retried: it is stored with the feed's backoff. Inspect a refresh with `wrangler workflows instances describe larafeed-feed-refresh <instanceId>`.

Favicon refresh uses a dedicated Queue. Every message contains one operation ID, and every consumer batch contains one message.

```text
refresh or Cron
  -> D1 job + outbox row
  -> Queue { operationId }
  -> consumer claims D1 lease
  -> bounded external work
  -> atomic D1 completion
```

Duplicate delivery is safe. Cron reclaims stale leases and redrives lost delivery with the same operation ID. D1 records bounded attempts, failure classes, and terminal state. Larafeed does not use Queue DLQs.

OPML imports run as a Workflow instead, one instance per import (`opml-import-<importId>`). Each feed is one step with up to 5 attempts and exponential backoff from 30 seconds. A feed that fails every attempt is recorded as failed and the import goes on. The Cron fails imports whose Workflow never started within 10 minutes, and imports with no progress for 15 minutes whose Workflow errored or was terminated. Inspect a stuck import with `wrangler workflows instances describe larafeed-opml-import opml-import-<importId>`.

Successful feed refreshes use an adaptive interval. A refresh that creates entries resets the interval to 15 minutes. Consecutive unchanged responses use 30 minutes, 1 hour, 2 hours, 6 hours, and then 24 hours. RSS `ttl`, HTTP `Cache-Control: max-age`, and HTTP `Expires` can increase that interval up to 24 hours. A 200 response replaces or clears the stored publisher hint; a 304 without a hint preserves it. Feed archive length does not affect scheduling because it does not measure publishing activity.

The legacy `entry_window_truncated` D1 column is no longer read or written. Keep it through the first deployment of this runtime because migrations run before Worker deployment. Remove the column in a later migration after all active Worker versions use the activity-based policy.

## Application limits

These are application bounds, not Cloudflare platform limits.

| Area | Important bounds |
| --- | --- |
| Feed refresh | 15-second deadline, 5 redirects, 10 MiB response, newest 20 valid entries, 15-minute to 24-hour adaptive interval, 4 attempts for D1 and runtime errors, 5-minute manual cooldown. A failed fetch is not retried in the same instance; the feed waits 1, 3, 6 and 12 hours after successive failures, then retries once a day, or later when `Retry-After` asks. No error stops refreshes. Ten 404 or 410 responses in a row (about a week) only label the feed as gone. After a 404, a 410, or a web page instead of a feed, refresh looks for another feed on the site and offers subscribers a switch that keeps read and starred state. The 20-entry window keeps the worst-case D1 commit below the 50-query Free-plan invocation limit. |
| OPML | 2 MB, 500 unique feeds, 50 outline levels, 4 feeds discovered at a time per import, 5 attempts per feed. |
| Favicons | 1 MiB site HTML head, 256 KiB manifest or inline image, 2 MiB remote image, 3 redirects, bounded ICO decoding, fixed 32×32 PNG or strictly sanitized SVG, 64 KiB stored output, 30-day refresh interval. |
| Article images | At most 100 sources per entry, 2 MiB source, fixed 1600 px scale-down, ownership required. |
| AI summaries | 50 KiB input, 15-second deadline, one retry, 512 output tokens, 32 KiB stored HTML. |

Feed refresh details are retained for 90 days. Daily chart aggregates are retained for 365 days. Finished favicon jobs and their outbox rows are retained for 7 days. Refresh Workflow instances are retained for 1 day, or 7 days when they errored. Authentication cleanup is bounded and preserves live sessions, credentials, links, and challenges.

## Security rules

- Web authentication uses passkeys only. The passkey-free [local development login](deployment.md#local-development-login) works only with `AUTH_ENVIRONMENT="development"` on a loopback origin.
- Unsafe web requests require an authenticated session, exact-origin checks, and CSRF validation.
- Mandatory Worker rate limits remain active when Turnstile is disabled.
- Enrollment links, recovery links, and app tokens are shown once; D1 stores hashes.
- Feed and image URLs reject credentials, fragments, unsafe ports, and local or private targets.
- Do not log article text, tokens, cookies, passkey payloads, or credential-bearing URLs.
- Do not place whole-host Cloudflare Access in front of Larafeed. It would break public health checks and compatibility clients.

## Monitoring

Logs, invocation logs, and traces are persisted at 100% sampling in every environment. Handled retries, discarded Queue messages, degraded Cron passes, HTTP failures, and favicon pipeline stages emit bounded structured fields. Use the parent trace to correlate detailed child failures with the Queue or scheduled invocation. Custom telemetry must never contain payloads, article text, credentials, raw URLs, or raw error messages.

Watch these signals separately for each environment:

- Worker errors, CPU time, and latency.
- Authentication failures and security events.
- D1 size, latency, rows read and written, errors, overload, and primary-versus-replica traffic by region.
- Queue backlog, oldest message age, retries, and consumer errors.
- Errored refresh Workflow instances.
- D1 outbox age, stale leases, terminal jobs, and oldest due feed.
- Stalled OPML imports and external fetch failure classes.
- Images transformations and AI Gateway usage, errors, and cost.

Investigate outbox age above 15 minutes, oldest due feeds above 60 minutes, or OPML imports stalled above 30 minutes. Configure provider budget alerts before enabling Images or AI.

## Incident response

1. Disable the producer with the relevant rollout control.
2. Pause its Queue consumer if accepted work must also stop.
3. Inspect the complete trace and its structured logs for the failed stage and safe error class. Use D1 only for authoritative job and outbox state.
4. Fix the cause. Do not create a new operation ID to replay existing work.
5. Resume the consumer at low concurrency.
6. Resume dispatch before scheduling.

For an authentication incident, revoke affected sessions and app tokens. Use operator recovery only when no enabled administrator can act.

## Worker rollback

Build the correct environment, inspect recent deployments, then select a known-good version:

```bash
bun run build
bunx --no-install wrangler deployments list
bunx --no-install wrangler rollback VERSION_ID --message "rollback"
```

Use `build:production` for the named production environment. A Worker rollback does not reverse D1 migrations, data changes, Queue deliveries, Images transformations, or AI calls.

## D1 recovery

An in-place Time Travel restore is destructive. Disable background producers, pause consumers, and record the current Worker version, bookmark, Queue backlog, and incident time before proceeding.

Inspect a recovery point without changing data:

```bash
bunx --no-install wrangler d1 time-travel info DB \
  --timestamp RFC3339_TIMESTAMP \
  --config wrangler.jsonc
```

After explicit approval, restore the reviewed bookmark:

```bash
bunx --no-install wrangler d1 time-travel restore DB \
  --bookmark BOOKMARK \
  --config wrangler.jsonc
```

Add `--env production` only for the named production environment. Confirm Cloudflare's current Time Travel retention before relying on a recovery point.

After restore:

1. Reapply migrations newer than the restored point.
2. Deploy schema-compatible Worker code.
3. Verify health, foreign keys, administrator access, and sampled reader data.
4. Reconcile D1 favicon jobs and outbox rows with the Queue backlog. Refresh instances that started before the restore point are harmless: their D1 batch applies only while the feed is still at their slot.
5. Resume consumers and dispatch at low concurrency before scheduling.

## Search index

`entry_search` is an FTS5 table that the scheduled indexer fills from `entries` and `entry_contents`, 200 entries per cron run. An entry is pending when `entries.search_indexed_at` is NULL or older than `updated_at`. The cron result span `app.cron.result` with `app.subsystem=search` reports `app.search.indexed` and `app.search.backlog`.

To rebuild the whole index, mark every entry pending; the cron catches up over the next runs:

```sql
UPDATE entries SET search_indexed_at = NULL;
```

Cloudflare cannot `wrangler d1 export` a database that contains virtual tables such as `entry_search`. Use Time Travel for recovery, and the app's OPML export for subscriptions.
