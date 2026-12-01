# Deploying Slugy to Cloudflare Workers (retired)

> **Status: retired, kept for reference.** Cloudflare Workers was dropped on
> 2026-12-01: the free plan allows **10 ms of CPU per request**
> ([limits](https://developers.cloudflare.com/workers/platform/limits/#account-plan-limits))
> while this app needs ~1 s per render, so every request returned
> `Error 1102 Worker exceeded resource limits`. Workers Paid would raise the
> limit to 30 s, but the project now deploys to Vercel (primary) and Netlify
> (standby) instead — see [netlify-deployment.md](./netlify-deployment.md).
>
> `wrangler.jsonc`, `open-next.config.ts` and `custom-worker.mjs` are inert on
> those hosts; `next.config.ts` only calls the adapter's dev hook under
> `next dev`. Re-read this file if you ever revisit Workers, and budget for the
> Paid plan.

Slugy runs on **Cloudflare Workers** through the
[`@opennextjs/cloudflare`](https://opennext.js.org/cloudflare) adapter (Next.js
Node.js runtime). Do **not** use `@cloudflare/next-on-pages`: it only supports
the Edge runtime, which this app does not use.

> **Status:** the application code is migrated. Custom-domain provisioning
> (`src/lib/domain-utils.ts`) still calls the Vercel Domains API — see
> [Remaining work](#remaining-work).

## Prerequisites

- A Cloudflare account with **Workers Paid** ($5/mo). The free plan's 3 MiB
  Worker limit and 10 ms CPU budget are not enough for this bundle.
- Node.js 20.9+ (Node 22+ recommended — `src/server/db.ts` uses the global
  `WebSocket` when present).
- Works on Windows, macOS and Linux. `@opennextjs/aws` copies traced files on
  Windows instead of symlinking, so Developer Mode is not required (older
  adapter versions failed with `EPERM: ... symlink`).

## One-time setup

```bash
npx wrangler login
npx wrangler r2 bucket create slugy-next-cache   # Next.js ISR cache
```

If the R2 bucket name is different, update `wrangler.jsonc` and
`open-next.config.ts` accordingly.

### Workers Builds settings (git-connected deploy)

| Field          | Value                             |
| -------------- | --------------------------------- |
| Build command  | `npx opennextjs-cloudflare build` |
| Deploy command | `npx wrangler deploy`             |
| Root directory | `/` (repo root)                   |

`npm ci` runs before the build command, so the `postinstall` hook
(`prisma generate`) executes first. `prisma.config.ts` only demands a real
`DATABASE_URL` for commands that open a connection; `generate`, `validate` and
`format` fall back to a placeholder, so a credential-free install succeeds.

### Environment variables

`next build` imports every route module while collecting page data, so a
module-scope `new Resend(...)` / `new Redis(...)` used to fail the build on CI,
where secrets are absent. Those clients are now lazy
(`src/lib/lazy.ts`), so the build itself needs **no** credentials — verified by
building with every `.env` file removed.

Build-time — **Build variables and secrets** in the Workers Builds settings.
Only the public values are genuinely required, because Next inlines
`NEXT_PUBLIC_*` into both the client and server bundles:

- `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_APP_DOMAIN`, `NEXT_PUBLIC_BASE_URL`,
  `NEXT_PUBLIC_APP_URL`, `NEXT_BASE_URL`, `NEXT_APP_URL`,
  `NEXT_PUBLIC_CHROME_STORE_URL`, `NEXT_PUBLIC_ASSETS`, and every
  `NEXT_PUBLIC_*_PRICE_ID` / `_PRODUCT_ID`

A missing `NEXT_PUBLIC_ROOT_DOMAIN` does not fail the build — it ships a Worker
that throws `Missing required env var: NEXT_PUBLIC_ROOT_DOMAIN` on every
request (`src/proxy.ts`). Missing price IDs silently disable checkout, and a
stale `NEXT_PUBLIC_BASE_URL` bakes `localhost:3000` into emails and redirects.
Copying the values from the Vercel project environment is the quickest way to
get the right set.

Runtime secrets (`npx wrangler secret put <NAME>` for each, or the dashboard):

- `DATABASE_URL`, `DATABASE_REPLICA_URL` (optional)
- `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `LINK_PASSWORD_COOKIE_SECRET`
- `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`
- `GITHUB_CLIENT_ID/SECRET`, `GOOGLE_CLIENT_ID/SECRET`
- `RESEND_API_KEY`, `EMAIL_FROM`
- `POLAR_*`, `CRON_SECRET`
- `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_R2_BUCKET_NAME`,
  `CLOUDFLARE_R2_ACCESS_KEY_ID`, `CLOUDFLARE_R2_SECRET_ACCESS_KEY`
- `INNGEST_*`, `QSTASH_*`, `TINYBIRD_*`, `SENTRY_AUTH_TOKEN` (optional services)

These are needed at **runtime only** — build variables are not visible to the
deployed Worker. `@opennextjs/cloudflare` copies the Worker's string bindings
into `process.env`, so `src/lib/env.ts` validates them on the first request.

`wrangler deploy` treats `vars` as the source of truth and would delete
dashboard-managed variables. `wrangler.jsonc` sets `"keep_vars": true` so they
survive every Workers Builds deploy; prefer dashboard secrets /
`wrangler secret put` over `vars` in the config file.

## Deploy

```bash
npm run preview   # builds + runs the Worker locally (workerd)
npm run deploy    # builds + deploys
```

The Worker is available at `https://<worker>.<account>.workers.dev` before DNS
is moved.

### Building on Windows or in CI

`@opennextjs/aws` copies traced files on `win32` instead of symlinking them, so
`npx opennextjs-cloudflare build` works from PowerShell without Developer Mode
(verified on `@opennextjs/cloudflare@1.20.19` / `wrangler@4.169.1`). Supported
deploy paths:

- **Cloudflare Workers Builds** (recommended): connect the GitHub repo in the
  Cloudflare dashboard and use the build/deploy commands and variables from
  [Workers Builds settings](#workers-builds-settings-git-connected-deploy).
- **GitHub Actions**: run `npm ci`,
  `npx opennextjs-cloudflare build`, then `npx wrangler deploy` on
  `ubuntu-latest` with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
  secrets, plus the env vars from above.
- **Windows or WSL locally**: `npm run deploy` after `npx wrangler login`. The
  local Prisma client is generated for your OS, so re-run the build on the same
  platform that deploys.

### Bundle size

`wrangler.jsonc` sets `"minify": true`; without it the Worker is ~10.2 MiB
compressed and **exceeds** the 10 MiB paid-plan limit. Latest dry-run on this
branch:

```
Total Upload: 35738.55 KiB / gzip: 9733.69 KiB   (9.50 MiB / 10.00 MiB)
```

The margin is ~500 KiB — enough for the current tree, not for a new heavy
dependency. Most of the bundle is the Prisma client plus the Next.js server
runtime. If it creeps over the limit again, `npx wrangler deploy --dry-run`
prints the total; trim by removing unused heavy server dependencies rather than
by disabling `minify`.

## DNS cutover

1. Add `slugy.co` to Cloudflare and move the nameservers. Recreate every
   existing record first (MX, SPF/DKIM/DMARC TXT, verifications) or mail and
   provider checks break.
2. Uncomment the `routes` block in `wrangler.jsonc`:
   - `slugy.co/*`
   - `*.slugy.co/*` — covers `app`, `bio`, `admin`, `api` and workspace
     subdomains. Wildcard routes need the zone on a paid plan.
3. Add proxied DNS records for the subdomains used by `src/proxy.ts`
   (`app`, `bio`, `admin`, `api`).
4. Turn on **SSL/TLS → Edge Certificates → Always Use HTTPS** for the zone.
   This is required: the Worker does **not** issue `http → https` redirects.
   The OpenNext Node-middleware adapter re-bases redirect `Location` values
   onto the incoming request origin, so an in-app upgrade would loop back to
   `http` instead of upgrading.
5. The `www → apex` redirect already lives in `next.config.ts`; remove the
   equivalent Vercel setting.

`src/proxy.ts` reads the `Host` header, so all routing (apex, app, bio,
custom domains) works unchanged once the routes are attached.

## Cron jobs

`vercel.json` crons are replaced by Cloudflare Cron Triggers:

- `triggers.crons` in `wrangler.jsonc`
- `scheduled()` in `custom-worker.mjs`, which calls the existing
  `/api/cron/*` routes through the `WORKER_SELF_REFERENCE` service binding with
  `Authorization: Bearer $CRON_SECRET`

Keep the two lists in sync if a schedule changes.

## Known differences from Vercel

| Area        | Behaviour on Workers                                                                                                                                                                                                                            |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `waitUntil` | Replaced by `after()` in `src/lib/background.ts`; OpenNext maps it to `ctx.waitUntil`                                                                                                                                                           |
| Analytics   | Vercel Analytics/Speed Insights removed — enable Cloudflare Web Analytics in the dashboard                                                                                                                                                      |
| Images      | Uses the `IMAGES` binding (Cloudflare Images). `minimumCacheTTL` is ignored                                                                                                                                                                     |
| Sentry      | Browser SDK remains (`src/instrumentation-client.ts`). The server/edge SDK is disabled: it cannot run on `workerd` and added ~4.5 MiB gzipped to the Worker. Use `@sentry/cloudflare` in `custom-worker.mjs` if server error tracking is needed |
| Prisma      | Uses the Neon HTTP driver; `serverExternalPackages` keeps the client patchable                                                                                                                                                                  |
| R2          | AWS SDK v3 (fetch based) instead of `aws-sdk` v2                                                                                                                                                                                                |
| HTTPS       | `http → https` comes from Cloudflare's **Always Use HTTPS** zone setting, not middleware — the adapter re-bases redirect `Location` values onto the request origin                                                                              |

## Remaining work

1. **Custom-domain provisioning.** `src/lib/domain-utils.ts` and
   `src/app/api/workspace/[workspaceslug]/domains/route.ts` create domains via
   the Vercel API and instruct customers to CNAME to `cname.vercel-dns.com`.
   Replace with Cloudflare for SaaS:
   - create a fallback origin for the Worker,
   - `POST /accounts/{account_id}/custom_hostnames` per customer domain,
   - return the `ownership_verification` TXT record and the CNAME target,
   - poll `GET .../custom_hostnames/{id}` for SSL status.
2. **Server error monitoring.** Decide between `@sentry/cloudflare` in
   `custom-worker.mjs` or Cloudflare Workers Logs
   (`observability.enabled` is already on).
3. **Inngest.** Point the Inngest app at the Worker URL and verify the
   `/api/inngest` route responds after cutover.

## Troubleshooting

- **Worker too large:** paid plan allows 10 MiB compressed. Check the `gzip`
  number printed by `wrangler deploy`.
- **CPU exceeded:** move per-request work (middleware does Redis + Postgres on
  every redirect) behind the existing cache or a Queue.
- **`Cannot find module '.open-next/worker.js'`:** build first; the file is
  generated by `opennextjs-cloudflare build`.
- **`PrismaConfigEnvError: Cannot resolve environment variable: DATABASE_URL`
  during `npm clean-install`:** the `postinstall` hook runs `prisma generate`
  before any build variable is needed. `prisma.config.ts` must not call
  `env("DATABASE_URL")` at load time — it uses a placeholder for
  generate/validate/format and only requires the real URL for connecting
  commands.
- **`Collecting page data` fails with `Missing API key … new Resend(...)` or
  `Missing Redis configuration`:** the build is running a commit from before
  the SDK clients became lazy (`src/lib/lazy.ts`). On the current tree the build
  needs no secrets at all — `npx next build` succeeds with every `.env` file
  removed.
- **Prisma engine error at runtime:** ensure `@prisma/client` is in
  `serverExternalPackages` and that `prisma generate` ran in the build.
- **Dashboard variables disappear after a deploy:** `keep_vars` must be `true`
  in `wrangler.jsonc` (it is), otherwise `wrangler deploy` deletes every
  variable it does not own.
- **`A request to the Cloudflare API failed` / `Authentication error` in the
  deploy step:** the Workers Builds deploy runs `npx wrangler deploy` with the
  build token; make sure the deploy command is not `npx wrangler deploy
--dry-run` and the Worker name in `wrangler.jsonc` (`slugy`) matches the one
  in the dashboard.
- **Windows build failures:** run under WSL or deploy from CI.
