# Deploy on Cloudflare

[中文指南](CLOUDFLARE_DEPLOY.md)

Each installation needs its own Cloudflare Worker, D1 database, Queue, and Cloudflare Access (Zero Trust) policy for admin access. This repository contains no shared account, database, or subscription. The commands below use PowerShell; replace `Copy-Item` with `cp` on macOS/Linux.

## 1. Prerequisites

Create a [Cloudflare account](https://dash.cloudflare.com/) with access to [Workers](https://developers.cloudflare.com/workers/), [D1](https://developers.cloudflare.com/d1/), [Queues](https://developers.cloudflare.com/queues/), and [Cloudflare Access (Zero Trust)](https://developers.cloudflare.com/cloudflare-one/policies/access/). Install Git and a Node.js version supported by the root `package.json`.

```powershell
git clone https://github.com/ccawmiku/subboost-cf-private.git
cd subboost-cf-private
npm ci
cd local
npx wrangler login
```

## 2. Create your resources

Pick a unique name in place of `subboost-my-instance`:

```powershell
npx wrangler d1 create subboost-my-instance
npx wrangler queues create subboost-my-instance-jobs
Copy-Item wrangler.example.jsonc wrangler.production.jsonc
```

Edit the private `wrangler.production.jsonc`: set the Worker name, D1 name and the `database_id` printed by `d1 create`, and set the same Queue name in the producer and consumer entries. This file is ignored by Git; the all-zero ID in `wrangler.example.jsonc` cannot be deployed.

Find your custom HTTPS domains or `workers.dev` subdomain in Cloudflare's Workers & Pages dashboard. If you serve multiple hostnames (e.g., primary + fallback domains), configure all of them under `routes` in `wrangler.production.jsonc`.

## 3. Configure Cloudflare Access & Subscription Compatibility (Required)

Local password, TOTP, and setup-token login have been replaced by Cloudflare Access + Worker RS256 JWT verification. Create a Self-hosted Application in **Cloudflare Zero Trust -> Access -> Applications**:

1. **Protected Domains**: Attach your admin hostname(s). If using multiple hostnames across different Access Applications, list all AUDs comma-separated in `CF_ACCESS_AUD`.
2. **Allow Policy**: Restrict login to your administrator email(s). Configure these `vars` in `wrangler.production.jsonc`:
   - `CF_ACCESS_TEAM_DOMAIN`: `https://<your-team>.cloudflareaccess.com`
   - `CF_ACCESS_AUD`: Application Audience tag(s), comma-separated
   - `CF_ACCESS_ALLOWED_EMAILS`: Comma-separated admin email allowlist for defense-in-depth
3. **Configure Access Bypass for subscription delivery and health checks**. Add Bypass for these paths so Clash/Mihomo and the deployment script can reach the Worker.
   - `/api/subscriptions/*/config.yaml` (preserves all existing subscription URLs)
   - `/sub/*/config.yaml` (short alias)
   - `/api/health/live` (deployment checks for `{"ok":true,"service":"subboost-local"}`)
   Subscription management and `/api/health/ready` remain protected by Access.
4. **Optional Public Subscription Origin**: Set `PUBLIC_SUBSCRIPTION_ORIGIN=https://sub.example.com` if you want generated links in the UI/API to use a dedicated public origin; existing `/api/subscriptions/<token>/config.yaml` and `/sub/<token>/config.yaml` URLs stay compatible across all bound Worker domains.
5. **Optional dual authentication for automation**. Create a Zero Trust **Service Token** and add it to a Service Auth policy. You can restrict the accepted Client IDs with `CF_ACCESS_ALLOWED_SERVICE_TOKENS`. For subscription management requests, send `CF-Access-Client-Id`, `CF-Access-Client-Secret`, and `Authorization: Bearer sbk_...` using a scoped key created in **Settings → API Key**. The Worker verifies both the Access JWT and the API key. `/api/health/ready` requires a valid Access identity. Account settings require a human administrator.

> For local loopback development only (`localhost` / `127.0.0.1` / `[::1]`) without Access vars configured, `.dev.vars` may set `CF_ACCESS_DEV_BYPASS=true` and `CF_ACCESS_DEV_EMAIL=dev@example.com`. Production and non-loopback `Host` headers fail closed.

## 4. Generate secrets and deploy for the first time

Replace the URL with **your own site URL**. The script creates `.production-secrets` (ignored by Git) containing `ENCRYPTION_KEY` and `APP_URL`, refusing to overwrite existing secrets.

```powershell
node scripts/create-cloudflare-secrets.mjs production https://subboost-my-instance.YOUR-SUBDOMAIN.workers.dev
node scripts/deploy-cloudflare.mjs production --initial
node scripts/smoke-cloudflare.mjs production
```

`--initial` accepts only an empty D1 database. After deployment, open your site in a browser and sign in through Cloudflare Access — the singleton administrator record is provisioned idempotently on first Access sign-in. Never put `.production-secrets`, `backup.key`, API keys, or real subscription URLs in Git or an issue.

## 5. Zero-downtime migration checklist (from Password + TOTP)

If upgrading an existing password/TOTP deployment:

1. **Configure Access and Bypass first**. Set up the Access self-hosted application and add the Bypass paths from section 3. Before deploying, verify that a request without cookies receives YAML at an existing subscription URL and gets the Worker's JSON response at `/api/health/live`.
2. **Add Access vars without rotating encryption**: Add `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD`, `CF_ACCESS_ALLOWED_EMAILS` (and optional `CF_ACCESS_ALLOWED_SERVICE_TOKENS`) to `wrangler.production.jsonc`. **Keep your existing `ENCRYPTION_KEY` unchanged.**
3. **Deploy and verify**:
   - Run `node scripts/deploy-cloudflare.mjs production`.
   - Sign in through Cloudflare Access and confirm existing subscriptions and **Settings -> Cloudflare Access / API Keys** load cleanly.
   - Verify unauthenticated `GET` to existing `/api/subscriptions/<token>/config.yaml` and `/sub/<token>/config.yaml` returns `200`.
   - If using API Keys + Service Tokens, run `node scripts/smoke-cloudflare.mjs production` with `SUBBOOST_API_KEY`, `CF_ACCESS_CLIENT_ID`, and `CF_ACCESS_CLIENT_SECRET`.
   - Confirm retired password/TOTP endpoints (`POST /api/auth/login`, `POST /api/auth/totp`) return `410`.
4. **Remove retired secrets (optional cleanup)**: Once verified, delete obsolete `JWT_SECRET`, `AUTH_PEPPER`, and `LOCAL_SETUP_TOKEN` secrets from the Worker (`npx wrangler secret delete <NAME>`). **Never delete or rotate `ENCRYPTION_KEY`**.

## 6. Update, back up, and sync with upstream

### Regular updates and backup verification

```powershell
git pull --ff-only
npm ci
cd local
node scripts/deploy-cloudflare.mjs production
node scripts/smoke-cloudflare.mjs production
```

`deploy-cloudflare.mjs` exports production D1 into an encrypted `.sbak` backup under `local/backups/`, verifies a local SQLite restore test, applies D1 migrations, and deploys. Keep `local/backups/`, `.subboost-cf-personal/backup.key`, and `.production-secrets` privately backed up together.

### Upstream `SubBoost/subboost` merge guide

Cloudflare-specific code is isolated in `local/cloudflare/` and mapped at build time in [local/vite.config.ts](../local/vite.config.ts) (`prisma`, `rate-limit`, `source-import`, `source-import-jobs`, `yaml-delivery`, `yaml-jobs`, `manual-refresh`, `subscription-atomic`, `auth-mode`, `rule-catalog`, `auth`), leaving `packages/core`, `packages/server-core`, and `packages/ui` untouched. After merging `upstream/main`:

1. Check if `local/src/lib/*` introduced new Node dependencies or PostgreSQL schema columns and mirror any needed columns in `local/cloudflare/prisma.ts` + `local/cloudflare/migrations/`.
2. If bindings in `local/wrangler.jsonc` changed, `npm --workspace @subboost/local run cf:typecheck` automatically runs `cf:types` on demand to regenerate `local/cloudflare/worker-configuration.d.ts` (gitignored, never committed);
3. Verify locally without touching live deployments:

   ```powershell
   npm run lint
   npm --workspace @subboost/local run cf:typecheck
   npm run check:local-app
   npm --workspace @subboost/local run build:vinext
   node local/scripts/verify-subscription-api.cjs
   npm run test:coverage
   ```

## 7. Troubleshooting

- **Source import shows 403:** the source may reject requests from Workers. After a queued import receives 403, the home page attempts an HTTPS browser fetch if the source allows cross-origin access. Background refresh still runs in the Worker and needs a Worker-accessible source.
- **Public YAML shows 503:** the Queue may still be preparing or retrying (subscriptions with inline nodes or proxy providers write ready YAML straight to D1 cache on save; remote-URL sources populate via Queue). An existing cache is served with `200` and `X-SubBoost-Stale: 1`.
- **401/403 after Access sign-in:** verify `CF_ACCESS_TEAM_DOMAIN` uses `https://<team>.cloudflareaccess.com` with no path, `CF_ACCESS_AUD` matches the Access Application AUD for the requested domain, and `CF_ACCESS_ALLOWED_EMAILS` includes your login email.
- **Custom domains:** attach the domain to the Worker and Access Application (including the YAML Bypass rules), update `APP_URL` (or `PUBLIC_SUBSCRIPTION_ORIGIN`), and redeploy — subscription tokens never need rotation.

## 8. License and source offer

This fork derives from [SubBoost](https://github.com/SubBoost/subboost) under [AGPL-3.0-only](../LICENSE). Keep license and origin notices. If you modify and serve this app, provide the corresponding source for the version you actually run. Set `NEXT_PUBLIC_SOURCE_REPOSITORY_URL` to your public source repository before building and deploying your version. See the [modification notice](../NOTICE.md).
