# Deploying Slugy to Cloudflare Workers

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
- The app builds on Linux. On Windows use WSL or deploy from CI: OpenNext
  creates symlinks in `.open-next/`, and without **Windows Developer Mode** the
  build dies with
  `EPERM: operation not permitted, symlink ... '.open-next/middleware/...'`.

## One-time setup

```bash
npx wrangler login
npx wrangler r2 bucket create slugy-next-cache   # Next.js ISR cache
```

If the R2 bucket name is different, update `wrangler.jsonc` and
`open-next.config.ts` accordingly.

### Environment variables

Build-time (must be set in **Build variables and secrets** if you use Workers
Builds — `NEXT_PUBLIC_*` values are inlined into the client bundle):

- `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_APP_DOMAIN`, `NEXT_PUBLIC_BASE_URL`,
  `NEXT_PUBLIC_APP_URL`, `NEXT_BASE_URL`, `NEXT_APP_URL`
- `NEXT_PUBLIC_CHROME_STORE_URL` and every `NEXT_PUBLIC_*_PRICE_ID`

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

`wrangler deploy` deletes dashboard-managed variables unless you pass
`--keep-vars`. `npm run deploy` does not, so prefer
`npm run deploy -- --keep-vars` once variables live in the dashboard.

## Deploy

```bash
npm run preview   # builds + runs the Worker locally (workerd)
npm run deploy    # builds + deploys
```

The Worker is available at `https://<worker>.<account>.workers.dev` before DNS
is moved.

### Building on Windows or in CI

OpenNext symlinks traced files, so a plain Windows build fails with `EPERM`.
Enable **Developer Mode** (Settings → System → For developers) to allow
symlinks, or build on Linux. Supported paths:

- **Cloudflare Workers Builds** (recommended): connect the GitHub repo in the
  Cloudflare dashboard, set the build command to
  `npx opennextjs-cloudflare build` and the deploy command to
  `npx wrangler deploy`, then add every environment variable under
  _Build variables and secrets_.
- **GitHub Actions**: run `npm ci`,
  `npx opennextjs-cloudflare build`, then `npx wrangler deploy` on
  `ubuntu-latest` with `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`
  secrets, plus the env vars from above.
- **WSL locally**: `wsl --install`, install Node 22 inside the distro, clone the
  repo into the Linux filesystem (not `/mnt/c`, and install dependencies there
  so native binaries match the platform), then run `npm run deploy`.

> The build in this repo was initially validated on Windows by temporarily
> patching
> `node_modules/@opennextjs/cloudflare/node_modules/@opennextjs/aws/dist/build/copyTracedFiles.js`
> to copy instead of `symlinkSync`. That patch is lost on `npm install` and is
> not maintained — use Developer Mode, WSL, or CI instead.

### Bundle size

`wrangler.jsonc` sets `"minify": true`; without it the Worker is ~10.2 MiB
compressed and **exceeds** the 10 MiB paid-plan limit. Current dry-run size:

```
custom-worker.js    8.40 MiB gz
query_compiler wasm 1.09 MiB gz
total               9.52 MiB / 10.00 MiB   (wrangler reports 9748 KiB)
```

Most of the bundle is the Prisma client plus the Next.js server runtime. If it
creeps over the limit again, `npx wrangler deploy --dry-run` prints the total;
trim by removing unused heavy server dependencies rather than by disabling
`minify`.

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
- **Prisma engine error:** ensure `@prisma/client` is in
  `serverExternalPackages` and that `prisma generate` ran in the build.
- **Windows build failures:** run under WSL or deploy from CI.
