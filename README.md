# Larafeed

<!-- badges -->

![Larafeed logo](.github/readme/logo.png)

Larafeed is a simple feed reader.

## Features

- A pleasant and snappy UI
  - Entries are marked as read when you view them
  - Entry links open in a new tab
  - Keyboard shortcuts and quick feed navigation
- RSS, Atom, RDF, and JSON Feed support
- Website feed discovery with a choice when several feeds are available
- Background feed updates
  - Failures are stored and displayed in the UI
- Custom feed names and categories
- Entry filtering per subscription by title, content, or author
- Read, starred, and archived entries
- AI-generated summaries
- Favicon display with automatic dark-mode styling
- OPML import and export
- Google Reader and Fever API support with revocable app tokens
  - Support is partial, but works with [Reeder Classic](https://reederapp.com/classic/)
- [MCP server](docs/mcp.md) for AI assistants, with OAuth sign-in and per-app revocation (off by default)
- Passkey-only private access
- Estimated reading time for each entry

### Screenshot

![Reader view screenshot](.github/readme/reader.png)

## Technical overview

```mermaid
flowchart LR
    Browser["React + Mantine<br/>React Router + TanStack Query"]
    Worker["Cloudflare Worker<br/>Hono + Effect"]
    D1[(D1)]
    Queues[Cloudflare Queues<br/>and Workflows]
    Cron[Cron Triggers]
    Images[Cloudflare Images]
    AI[AI Gateway]
    WorkersAI[Workers AI]
    Feeds[Feed publishers]

    Browser <--> Worker
    Worker <--> D1
    Worker <--> Queues
    Cron --> Worker
    Worker --> Images
    Worker --> AI --> WorkersAI
    Worker --> Feeds
```

- The TypeScript backend runs on [Cloudflare Workers](https://workers.cloudflare.com/) with [Hono](https://hono.dev/) for routing and [Effect](https://effect.website/) for application logic.
- The frontend uses React with the amazing [Mantine](https://mantine.dev/) components and hooks, React Router, and TanStack Query.
- D1 stores users, subscriptions, entries, sessions, feed schedules, and favicon job state.
- Workflows run feed refreshes and OPML imports. A Queue processes favicons one feed at a time.
- Feed requests use conditional HTTP headers to avoid downloading unchanged content, then adapt their next refresh from observed changes and publisher cache hints.
- Cloudflare Images proxies article images for privacy and performance.
- AI summaries use Workers AI through Cloudflare AI Gateway and are cached in D1.
- Google Reader and Fever APIs are implemented from scratch.
  - I relied heavily on the implementations in [FreshRSS](https://github.com/FreshRSS/FreshRSS/tree/edge/p/api) and [Miniflux](https://github.com/miniflux/v2/tree/main/internal).
  - Using [Reeder Classic](https://reederapp.com/classic/) with Miniflux as a backend, I inspected the API calls with [mitmproxy](https://mitmproxy.org/) to reverse-engineer the protocols.

## Deploy to Cloudflare

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/angristan/larafeed)

The installer provisions the Worker, D1 database, KV namespaces, and Queues, then applies all D1 migrations. It asks for the public HTTPS origin and a private operator secret used to create the first administrator enrollment link.

See the [deployment guide](docs/deployment.md) for administrator enrollment and optional integrations. Operational and reader-client details are in the [operations](docs/operations.md), [compatibility API](docs/compatibility-apis.md), and [MCP](docs/mcp.md) guides.

## Development

Requirements: Node.js 24 and Bun 1.3.14.

```bash
bun install --frozen-lockfile
bunx --no-install playwright install chromium
cp .dev.vars.local.example .dev.vars
bun run d1:migrate:local
bun run dev
```

To sign in without a passkey, use **Sign in without passkey** on the login page. `.dev.vars.local.example` enables it; on an empty database, signing in as `dev` creates the first admin. See [local development login](docs/deployment.md#local-development-login).

After you sign in once, `bun run db:seed:local` replaces that user's reader data in the local D1 database with 25 fabricated feeds (about 800 entries, every feed state, 90 days of charts and refresh history), 23 real public feeds left to fetch, app tokens, an MCP connection, and an OPML import. With `bun run dev` running, `bun run db:seed:local -- --fetch http://localhost:5173` also runs the refresh cron until every real feed was fetched.

Run the complete validation suite with `bun run validate`.

## License

Larafeed is licensed under the [MIT license](LICENSE).
