# Agent notes

## Deployment

Production deploys automatically. The Cloudflare Workers Builds trigger "Deploy production" runs on every push to `main`:

1. `bun run build:production`
2. `bun run d1:migrate:production && bun run deploy:artifact`

Pushing to `main` therefore applies the production D1 migrations and replaces the live `larafeed` Worker. Do not run `bun run deploy:production` after a push; the build already deploys that commit. Check the build result in the Worker's **Deployments** tab in the Cloudflare dashboard, or through the Workers Builds API.
