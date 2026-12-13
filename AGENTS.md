# Agent notes

## Deployment

Production deploys automatically. Before merging the cf migration, configure the four LARAFEED_PRODUCTION_ build variables in docs/operations.md. The Cloudflare Workers Builds trigger "Deploy production" runs on every push to `main`:

1. `bun run build:production`
2. `bun run d1:migrate:production && bun run deploy:artifact`

Pushing to `main` therefore applies the production D1 migrations and replaces the live `larafeed` Worker. Do not run `bun run deploy:production` after a push; the build already deploys that commit. Check the build result in the Worker's **Deployments** tab in the Cloudflare dashboard, or through the Workers Builds API.

GitHub Actions (Lint, Tests) run separately and do not gate the deploy, so a red CI run can still ship. Check them after each push with `gh run list --branch main`.

## Dependencies and generated types

Run `bun install --frozen-lockfile` before you rely on local tooling, and again after `bun.lock` changes. CI installs exactly what `bun.lock` pins, so a stale `node_modules` gives local results CI does not reproduce. For example, an older cf CLI generates a different `.cloudflare/types/index.d.ts`.

`.cloudflare/types/index.d.ts` is generated. After you add or change a binding or var in `cloudflare.config.ts`, run `bun run types:cloudflare` and commit the result. Never edit the file by hand. `bun run types:check:cloudflare` must pass before you push; CI runs it in both Lint and Tests.
