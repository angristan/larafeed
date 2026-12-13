# Deployment

Larafeed runs as one Cloudflare Worker with Static Assets, D1, two Workers KV namespaces, three Workflows, Cron, three rate-limit bindings, and an optional Images binding. Image routes use their own `IMAGE_RATE_LIMITER`, which only counts images that miss the transform cache.

## CLI deployment

Use Node.js 24.22+ (24.x), Bun 1.3.14 and a Cloudflare account with a workers.dev subdomain. The portable Worker is named `larafeed-template`. Make sure that name and the associated Workflow names are available in your account. The separate `prod` mode is for the maintainer only.

```bash
bun install --frozen-lockfile
node node_modules/cf/bin/cf login
node node_modules/cf/bin/cf d1 create --name larafeed-template
node node_modules/cf/bin/cf kv namespaces create --title larafeed-template-full-content
node node_modules/cf/bin/cf kv namespaces create --title larafeed-template-oauth
```

Export the IDs returned above and the exact public hostname, without scheme or trailing slash. Save these settings outside Git and export them again for upgrades. Existing installations must reuse their original database, namespaces, Worker name and passkey hostname. If you have renamed the Worker or Workflows, match those names in `cloudflare.config.ts` before building.

```bash
export LARAFEED_DOMAIN=larafeed-template.your-subdomain.workers.dev
export LARAFEED_D1_ID=YOUR_DATABASE_UUID
export LARAFEED_FULL_CONTENT_KV_ID=YOUR_FULL_CONTENT_NAMESPACE_ID
export LARAFEED_OAUTH_KV_ID=YOUR_OAUTH_NAMESPACE_ID
```

Use a lowercase hostname. The Worker derives its WebAuthn RP ID from this configured origin, never from the request Host header. A custom hostname must already be routed to the portable Worker.

For the first deployment only, create an ignored secret file without overwriting an existing one:

```bash
(umask 077; set -C; printf 'AUTH_OPERATOR_SECRET=%s\n' "$(openssl rand -hex 32)" > .dev.vars.deploy)
```

Store the value in a password manager for administrator enrollment and recovery. Do not copy development credentials into this file. The portable deploy passes it to cf with `--secrets-file` if present; remove the file after successful upload and backup. Existing installations should retain their current Worker secret.

```bash
bun run deploy:check
bun run deploy
```

The deploy builds the portable Worker, dry-runs it, applies remote migrations from `./migrations` and deploys the same artifact. Do not use bare `cf deploy`: it skips the migration step. After initial deployment enable Read Replication in the D1 database settings. To upgrade, pull the new revision, run `bun install --frozen-lockfile`, re-export your settings and run `bun run deploy`.

Local dev and seed commands now use `.cloudflare/state`, not `.wrangler/state`. Run `bun run d1:migrate:local` and create a fresh local user before seeding. This does not touch remote data.

## Create the first administrator

Run this from an interactive terminal after deployment. The script asks for the operator secret with terminal echo disabled, so the value does not enter shell history.

```bash
bun run auth:access-link -- \
  --url https://reader.example.com/api/auth/operator/access-link \
  --mode initial-admin \
  --username admin \
  --email admin@example.com \
  --display-name Admin
```

Replace `reader.example.com` with the deployment hostname. Open the returned URL and register a passkey. The one-time token is stored in the URL fragment and expires after 30 minutes.

If every administrator loses access, recover an existing enabled administrator:

```bash
bun run auth:access-link -- \
  --url https://reader.example.com/api/auth/operator/access-link \
  --mode recover-admin \
  --user-id USER_ID
```

Administrators can invite and recover other users from `/admin/users`. Non-interactive automation can inject `LARAFEED_OPERATOR_SECRET` through its secret store. Do not use an inline literal assignment in a shell command.

### Local development login

For local development only, `AUTH_DEV_LOGIN_ENABLED="true"` adds **Sign in without passkey** to the login page. It calls `POST /api/auth/dev-login` with a username and creates a normal session. If the database has no users, signing in as `dev` creates the first admin, `Developer`. Each sign-in records an `authentication.dev_login_succeeded` security event. `.dev.vars.local.example` sets the flag. Never set it in `cloudflare.config.ts`: the Worker rejects its auth configuration when the flag is `"true"` and `AUTH_ENVIRONMENT` is not `development` or the `AUTH_ORIGIN` host is not `localhost`, `127.0.0.1`, or `[::1]`. When the flag is absent or `"false"`, the endpoint returns 404 like an unknown route.

## Import subscriptions

Open `/settings/opml` and upload an OPML file. Imports are asynchronous and can partially succeed. A stale `xmlUrl` can recover through its safe `htmlUrl`; the first discovered posts are stored before the item succeeds. Exports use canonical feed URLs and preserve categories and custom titles. The current limits are 2 MB, 500 unique feed URLs, and 50 outline levels.

## Optional features

All optional integrations fail closed.

### Turnstile

Turnstile is disabled by default. To enable it:

1. Create hostname-bound Turnstile keys.
2. Set `TURNSTILE_SITE_KEY` and `TURNSTILE_SECRET_KEY` as Worker secrets.
3. Set `TURNSTILE_ENABLED=true` and deploy again.

Both keys are required when enabled. Passkey rate limiting and exact-origin checks remain active when Turnstile is disabled.

### Images and favicons

Set `IMAGES_ENABLED=true` to enable ownership-checked article image transforms. Also set `FAVICON_REFRESH_ENABLED=true` to discover and normalize favicons. Bitmap favicons are normalized to 32×32 PNGs. SVG favicons pass through a strict local allowlist sanitizer and are stored separately with sandboxed delivery headers. Favicons are stored in D1; Larafeed does not require R2.

Migration `0018_favicon_svg_assets.sql` supports a safe Worker rollback. An older Worker treats SVG-backed hashes as missing, so the client shows its RSS fallback icon. Redeploy an SVG-aware Worker to restore those favicons; do not drop the SVG table during a routine rollback.

### AI summaries

AI summaries run on [Workers AI](https://developers.cloudflare.com/workers-ai/) through the `AI` binding, routed via [AI Gateway](https://developers.cloudflare.com/ai-gateway/). No API keys or secrets are needed; usage bills to the Workers plan (10,000 free Neurons per day, then $0.011 per 1,000 Neurons on Workers Paid).

Set `AI_SUMMARY_ENABLED=true`, `AI_GATEWAY_NAME`, and `AI_MODEL` (a Workers AI model such as `@cf/mistralai/mistral-small-3.1-24b-instruct`), then deploy. The named gateway must exist in the account; use `default` to auto-create one on first use. Request logging follows the gateway's own settings (managed in `cloudflare-tf`).

## Next steps

- Check `GET /up` and `GET /api/health`.
- Import subscriptions through OPML.
- Review errored Workflow instances before increasing refresh capacity.
- Read the [operations guide](operations.md) before rollback or recovery.
- Read the [compatibility API guide](compatibility-apis.md) when configuring a reader client.
- Read the [MCP guide](mcp.md) before connecting an AI assistant.
