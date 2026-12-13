# Operations

D1 is authoritative for users, reader data, sessions, imports, summaries, and feed and favicon schedules. Background work runs as Workflow instances, which carry only IDs. They provide execution and retries, not durable history.

## Routine commands

```bash
bun run validate          # full local validation and deployment dry runs
bun run validate:release  # canonical gate, including production-shaped D1 validation
bun run deploy:check      # portable deployment dry run
bun run deploy            # checked migration and deployment of the portable environment
```

The maintainer mode (`prod`) uses the matching `:production` scripts. Each deployment script runs this fixed sequence:

```text
build -> deployment dry run -> remote D1 migration -> deploy the same build output
```

The Vite build selects the environment and writes the flattened deployment configuration. Both cf deploy commands use `--prebuilt` to consume the same `.cloudflare/output/v1` artifact. The final command pins the Worker by name. Do not change resource IDs between build and deployment; rebuild if they change. Nothing rebuilds between the dry run and deployment.

Cloudflare Workers Builds watches `main` and deploys production automatically. Keep its two fields in step with this repository:

| Field | Value |
| --- | --- |
| Build command | `bun run build:production` |
| Deploy command | `bun run d1:migrate:production && bun run deploy:artifact` |

Workers Builds installs dependencies before running the build command, using the package manager named in `packageManager` (`bun@1.3.14`) and the matching `bun.lock`. Leave `BUN_VERSION` and `NODE_VERSION` unset: they override the pinned toolchain.

Before merging, set these **build variables** on the production trigger, using the existing resources, not new ones:

- `LARAFEED_PRODUCTION_DOMAIN` — public hostname without scheme or path
- `LARAFEED_PRODUCTION_D1_ID` — UUID of the existing larafeed database
- `LARAFEED_PRODUCTION_FULL_CONTENT_KV_ID` — existing FULL_CONTENT_KV namespace ID
- `LARAFEED_PRODUCTION_OAUTH_KV_ID` — existing OAUTH_KV namespace ID

Keep AUTH_OPERATOR_SECRET on the Worker, not in the build environment. The build script selects `--mode prod`; Vite's normal `production` mode is intentionally portable. Use Node 24.22 or later in the 24.x line. The validation workflow uses synthetic resource IDs only.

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

`REFRESH_DUE_LIMIT` controls how many due feeds each Cron run starts and must stay between 1 and 100.

## Background jobs

Feed refreshes run as a Workflow, one instance per refresh. Each Cron run starts an instance for every due feed, with the ID `refresh-<feedId>-<nextRefreshAt>-<hour>`: the same due feed gets the same ID until it has been due for another hour, so a failed instance is tried again an hour later. A manual refresh starts `refresh-manual-<feedId>-<key>`. Starting an ID that already exists does nothing.

```text
Cron or request
  -> Workflow instance { feedId, slot = next_refresh_at }
  -> step "refresh feed": fetch, then one D1 batch
     that applies only while next_refresh_at = slot
  -> step "schedule favicon"
```

The D1 batch moves `next_refresh_at` last, so a refresh that runs twice, or races another instance for the same slot, stores its result once. The step retries D1 and runtime errors 3 times with exponential backoff from 30 seconds. A failed fetch is not retried: it is stored with the feed's backoff. Inspect a refresh with `cf workflows instances get <instanceId> --workflow-name larafeed-feed-refresh`.

Favicon refreshes run as a Workflow too, with params `{ feedId, since }`, where `since` is the feed's `favicon_updated_at`. The refresh stores its result only while the feed still has that value, so running it twice stores it once. Each Cron run starts `favicon-<feedId>-<since>` for up to 20 subscribed feeds whose favicon is older than 30 days; a feed refresh and a new subscription start the same ID for their feed. The refresh button starts `favicon-manual-<feedId>-<token>`, even for a recent favicon. The step makes 6 attempts, 30 seconds to 8 minutes apart. When all fail, a stale favicon counts as checked 29 days ago, so the Cron tries it again a day later. Inspect a refresh with `cf workflows instances get <instanceId> --workflow-name larafeed-favicon-refresh`.

OPML imports run as a Workflow, one instance per import (`opml-import-<importId>`). Each feed is one step with up to 5 attempts and exponential backoff from 30 seconds. A feed that fails every attempt is recorded as failed and the import goes on. The Cron fails imports whose Workflow never started within 10 minutes, and imports with no progress for 15 minutes whose Workflow errored or was terminated. Inspect a stuck import with `cf workflows instances get opml-import-<importId> --workflow-name larafeed-opml-import`.

Successful feed refreshes use an adaptive interval. A refresh that creates entries resets the interval to 15 minutes. Consecutive unchanged responses use 30 minutes, 1 hour, 2 hours, 6 hours, and then 24 hours. RSS `ttl`, HTTP `Cache-Control: max-age`, and HTTP `Expires` can increase that interval up to 24 hours. A 200 response replaces or clears the stored publisher hint; a 304 without a hint preserves it. Feed archive length does not affect scheduling because it does not measure publishing activity.

## Application limits

These are application bounds, not Cloudflare platform limits.

| Area | Important bounds |
| --- | --- |
| Feed refresh | 15-second deadline, 5 redirects, 10 MiB response, newest 20 valid entries, 15-minute to 24-hour adaptive interval, 4 attempts for D1 and runtime errors, 5-minute manual cooldown. A failed fetch is not retried in the same instance; the feed waits 1, 3, 6 and 12 hours after successive failures, then retries once a day, or later when `Retry-After` asks. No error stops refreshes. Ten 404 or 410 responses in a row (about a week) only label the feed as gone. After a 404, a 410, or a web page instead of a feed, refresh looks for another feed on the site and offers subscribers a switch that keeps read and starred state. The 20-entry window keeps the worst-case D1 commit below the 50-query Free-plan invocation limit. |
| OPML | 2 MB, 500 unique feeds, 50 outline levels, 4 feeds discovered at a time per import, 5 attempts per feed. |
| Favicons | 1 MiB site HTML head, 256 KiB manifest or inline image, 2 MiB remote image, 3 redirects, bounded ICO decoding, fixed 32×32 PNG or strictly sanitized SVG, 64 KiB stored output, 30-day refresh interval. |
| Article images | At most 100 sources per entry, 2 MiB source, fixed 1600 px scale-down, ownership required. |
| AI summaries | 50 KiB input, 15-second deadline, one retry, 512 output tokens, 32 KiB stored HTML. |

Feed refresh details are retained for 90 days. Daily chart aggregates are retained for 365 days. Feed refresh Workflow instances are retained for 1 day, or 7 days when they errored. Favicon refresh instances are retained for 1 day. Authentication cleanup is bounded and preserves live sessions, credentials, links, and challenges.

## Security rules

- Web authentication uses passkeys only. The passkey-free [local development login](deployment.md#local-development-login) works only with `AUTH_ENVIRONMENT="development"` on a loopback origin.
- Unsafe web requests require an authenticated session, exact-origin checks, and CSRF validation.
- Mandatory Worker rate limits remain active when Turnstile is disabled.
- Enrollment links, recovery links, and app tokens are shown once; D1 stores hashes.
- Feed and image URLs reject credentials, fragments, unsafe ports, and local or private targets.
- Do not log article text, tokens, cookies, passkey payloads, or credential-bearing URLs.
- Do not place whole-host Cloudflare Access in front of Larafeed. It would break public health checks and compatibility clients.

## Monitoring

Logs, invocation logs, and traces are persisted at 100% sampling in every environment. Handled failures, degraded Cron passes, HTTP failures, and favicon pipeline stages emit bounded structured fields. Use the parent trace to correlate detailed child failures with the Workflow or scheduled invocation. Custom telemetry must never contain payloads, article text, credentials, raw URLs, or raw error messages.

Watch these signals separately for each environment:

- Worker errors, CPU time, and latency.
- Authentication failures and security events.
- D1 size, latency, rows read and written, errors, overload, and primary-versus-replica traffic by region.
- Errored feed refresh and favicon refresh Workflow instances.
- Oldest due feed.
- Stalled OPML imports and external fetch failure classes.
- Images transformations and AI Gateway usage, errors, and cost.

Investigate oldest due feeds above 60 minutes, or OPML imports stalled above 30 minutes. Configure provider budget alerts before enabling Images or AI.

## Incident response

1. Disable new work with the relevant rollout control.
2. Pause or terminate the Workflow instances if started work must also stop.
3. Inspect the complete trace and its structured logs for the failed stage and safe error class.
4. Fix the cause, then turn the rollout control back on.

For an authentication incident, revoke affected sessions and app tokens. Use operator recovery only when no enabled administrator can act.

## Worker rollback

In Workers & Pages, open the target Worker (`larafeed` for production, `larafeed-template` for portable), then Deployments. Inspect recent deployments and roll back to a known-good version. A Worker rollback does not reverse D1 migrations, data changes, started Workflow instances, Images transformations, or AI calls.

## D1 recovery

An in-place Time Travel restore is destructive. Disable background work with the rollout controls, and record the current Worker version, bookmark, and incident time before proceeding.

Inspect a recovery point without changing data:

```bash
bun run cf d1 time-travel get-bookmark "$LARAFEED_D1_ID" --timestamp RFC3339_TIMESTAMP
```

After explicit approval, restore the reviewed bookmark:

```bash
bun run cf d1 time-travel restore "$LARAFEED_D1_ID" --bookmark BOOKMARK
```

For production, use `"$LARAFEED_PRODUCTION_D1_ID"` instead. Verify the target UUID before running either command. Confirm Cloudflare's current Time Travel retention before relying on a recovery point.

After restore:

1. Reapply migrations newer than the restored point.
2. Deploy schema-compatible Worker code.
3. Verify health, foreign keys, administrator access, and sampled reader data.
4. Turn background work back on. Workflow instances that started before the restore point are harmless: they store their result only while the feed still has the value they started from.

## Search index

`entry_search` is an FTS5 table that the scheduled indexer fills from `entries` and `entry_contents`, 200 entries per cron run. An entry is pending when `entries.search_indexed_at` is NULL or older than `updated_at`. The cron result span `app.cron.result` with `app.subsystem=search` reports `app.search.indexed` and `app.search.backlog`.

To rebuild the whole index, mark every entry pending; the cron catches up over the next runs:

```sql
UPDATE entries SET search_indexed_at = NULL;
```

Cloudflare cannot export a D1 database that contains virtual tables such as `entry_search`. Use Time Travel for recovery, and the app's OPML export for subscriptions.
