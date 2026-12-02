# SubBoost CF Personal

[中文](README.md) · [Deployment guide](docs/CLOUDFLARE_DEPLOY.en.md) · [Subscription management API (Chinese)](docs/SUBSCRIPTION_API.md)

An unofficial Cloudflare edition of [SubBoost](https://github.com/SubBoost/subboost). Import subscription URLs, YAML, or node links and generate Clash/Mihomo YAML using proxy groups, rules, DNS settings, and multiple sources. The Cloudflare runtime is designed for a single administrator operating their own instance and sources.

## Deploy and use

Use the [deployment guide](docs/CLOUDFLARE_DEPLOY.en.md) to provision a Worker, D1 database, Queue, and Cloudflare Access application. Create an instance-specific configuration from [wrangler.example.jsonc](local/wrangler.example.jsonc). Sign in with Access, add sources and rules, save a subscription, and copy its YAML URL. Each instance supports up to 20 subscriptions, with at most 10 sources and 100 nodes per subscription.

- Administrative routes verify Access JWTs. Download clients use tokenized YAML URLs. The deployment guide explains the required Access Bypass paths.
- D1 stores subscriptions, settings, and generated YAML. A Queue runs source previews, refreshes, and YAML generation, and a Cron trigger schedules periodic work.
- `APP_URL`, `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, and `CF_ACCESS_ALLOWED_EMAILS` identify the application and its Access policy. Set `ENCRYPTION_KEY` as a Worker secret. Optionally set `PUBLIC_SUBSCRIPTION_ORIGIN` to use a single domain for download links.
- Keep the database, encryption key, and download paths when upgrading or changing domains. See the deployment guide for backups, D1 migrations, and migration from password and TOTP authentication.

See the [Cloudflare runtime overview (Chinese)](local/cloudflare/README.md) for the request flow. The workspace also retains upstream Next.js, PostgreSQL, Prisma, and [Docker Compose](local/docker-compose.yml) self-hosting code. See [upstream](https://github.com/SubBoost/subboost) for its self-hosting guidance.

## Develop and verify

Use a Node.js version supported by the root `package.json`. Run the following from the repository root.

```sh
npm ci
npm run lint
npm run test:coverage
npm run check:local-app
npm --workspace @subboost/local run cf:typecheck
npm --workspace @subboost/local run build:vinext
node local/scripts/verify-subscription-api.cjs
```

CI verifies the self-hosted app, Cloudflare types, the vinext build, and subscription API behavior under Miniflare. [CI configuration](.github/workflows/ci.yml) · [Contributing](docs/CONTRIBUTING.md)

## Upstream and license

This edition retains the upstream [GNU AGPL-3.0-only](LICENSE) license and author notices. See the [modification notice](NOTICE.md) and [third-party notices](docs/THIRD_PARTY_NOTICES.md). When operating a modified service for network users, set `NEXT_PUBLIC_SOURCE_REPOSITORY_URL` to the corresponding source of the deployed version.
