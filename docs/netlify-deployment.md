# Deploying Slugy: Vercel (primary) + Netlify (standby)

Slugy runs on **Vercel** day to day and can be re-pointed at **Netlify** when
Vercel usage limits are hit (and back again). Both targets run the same Node.js
build — no platform-specific code path, no edge runtime, no adapter patches in
application code.

> **Cloudflare Workers is retired.** The free plan gives 10 ms of CPU per
> request; one Next.js render of this app costs ~1 s, so every page died with
> `Error 1102 Worker exceeded resource limits`. `wrangler.jsonc`,
> `open-next.config.ts` and `custom-worker.mjs` are kept for reference only and
> are inert on Vercel/Netlify. See
> [cloudflare-deployment.md](./cloudflare-deployment.md).

## How each host runs this app

| Concern    | Vercel                                  | Netlify                                                      |
| ---------- | --------------------------------------- | ------------------------------------------------------------ |
| Build      | `next build` (auto-detected)            | `npm run build`, `publish = .next` (OpenNext-based runtime)  |
| Runtime    | Node.js serverless functions            | Node.js functions (`@netlify/plugin-nextjs`, auto-installed) |
| Middleware | `src/proxy.ts` (Node.js runtime)        | same — bundled as a Node middleware handler, not edge        |
| Images     | `next/image` optimizer                  | Netlify Image CDN via the Next runtime                       |
| Crons      | `vercel.json` → `crons`                 | `netlify/functions/cron-*.mjs` (Scheduled Functions)         |
| Geo        | `x-vercel-ip-*` headers                 | `x-nf-geo` (base64 JSON) — see below                         |
| Limits     | Hobby cap: function GB-hours, edge reqs | Credit-based Starter plan — check current pricing            |

Netlify supports Next.js 13.5+ — including **Next 16, Turbopack and the React
Compiler** — through its [OpenNext-based runtime](https://docs.netlify.com/build/frameworks/framework-setup-guides/nextjs/overview/),
with no config beyond `netlify.toml`.

## Files that make Netlify work

| File                                              | Purpose                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------- |
| `netlify.toml`                                    | Build command, `publish = .next`, Node 22, functions dir         |
| `netlify/functions/cron-usage.mjs`                | `15 2 * * *` → `GET /api/cron/usage`                             |
| `netlify/functions/cron-subscription-renewal.mjs` | `0 2 * * *` → `GET /api/cron/subscription-renewal`               |
| `netlify/functions/cron-webhook-deliveries.mjs`   | `30 2 * * *` → `GET /api/cron/webhook-deliveries`                |
| `netlify/functions/cron-domain-ssl.mjs`           | `0 * * * *` → `GET /api/cron/domain-ssl` (certificate sweep)     |
| `netlify/lib/cron.mjs`                            | Shared runner: `Authorization: Bearer $CRON_SECRET`, 9 s timeout |

Scheduled Functions are a Netlify Functions feature, not a config block, so each
schedule is its own function. They are **UTC**, same as `vercel.json`. Keep the
two lists in sync if a schedule changes.

## One-time Netlify setup

1. **Import the repo** — Netlify auto-detects Next.js and installs
   `@netlify/plugin-nextjs`. Leave "Build command" empty so `netlify.toml`
   wins.
2. **Environment variables** — Site configuration → Environment variables. Use
   the same values as the Vercel project; Netlify exposes them to the build
   _and_ to functions (one set, unlike Workers).

   Required for the app to boot (`src/lib/env.ts` fails fast otherwise):
   - `DATABASE_URL`, `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`
   - `POLAR_MODE`, `POLAR_ACCESS_TOKEN`, `POLAR_WEBHOOK_SECRET`,
     `POLAR_SUCCESS_URL`
   - `RESEND_API_KEY`, `EMAIL_FROM`
   - `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`

   Required for correct output (inlined at build time — a stale value ships):
   - `NEXT_PUBLIC_ROOT_DOMAIN`, `NEXT_PUBLIC_APP_DOMAIN`, `NEXT_PUBLIC_BASE_URL`,
     `NEXT_PUBLIC_APP_URL`, `NEXT_BASE_URL`, `NEXT_APP_URL`
   - `NEXT_PUBLIC_CHROME_STORE_URL`, `NEXT_PUBLIC_ASSETS`, every
     `NEXT_PUBLIC_*_PRICE_ID` / `_PRODUCT_ID`

   Needed by features, not by boot:
   - `CRON_SECRET` (required for the three scheduled functions)
   - `GITHUB_CLIENT_ID/SECRET`, `GOOGLE_CLIENT_ID/SECRET`,
     `LINK_PASSWORD_COOKIE_SECRET`, `QSTASH_*`, `TINYBIRD_*`, `INNGEST_*`,
     `CLOUDFLARE_R2_*` (file uploads), `DATABASE_REPLICA_URL`

3. **Domains** — add `slugy.co` as the primary domain, then each subdomain as a
   domain alias: `www`, `app`, `bio`, `admin`, `api`, `webhook`. See
   [Domains and custom domains](#domains-and-custom-domains) before planning
   customer domains.
4. **Deploy.** First build takes ~5 min (`next build` + Prisma generate + the
   Next runtime).

## Domains and custom domains

The app routes by `Host` (`src/proxy.ts`), and the subdomain set is **fixed** —
`app`, `bio`, `admin`, `api`, `webhook` under `NEXT_PUBLIC_ROOT_DOMAIN`. That
matters because Netlify does **not** allow wildcard subdomains by default:

- Wildcards (`*.slugy.co`) must be enabled by Netlify support, require Netlify
  DNS or a custom wildcard certificate, and are only available on a **paid
  team** ([Netlify support thread](https://answers.netlify.com/t/unable-to-get-wildcard-subdomains-working-on-free-plan-with-custom-domain/127021)).
- You do not need them: six explicit aliases cover every host the app serves.

### Customer custom domains

Both hosts are supported by the same code:
[`src/lib/domains/provider.ts`](../src/lib/domains/provider.ts) defines a small
`HostingProvider` interface (`add` / `remove` / `verify` / `checkDns` /
`dnsInstructions`) with a Vercel implementation (Domains API) and a Netlify
implementation (site domain aliases). `src/lib/domain-utils.ts` re-exports them,
so the API routes and UI never mention a platform.

Which one runs is decided by `CUSTOM_DOMAIN_PROVIDER` (`vercel` | `netlify`); if
unset it picks whichever credentials exist. Set on the Netlify site:

| Variable                            | Value                                                          |
| ----------------------------------- | -------------------------------------------------------------- |
| `CUSTOM_DOMAIN_PROVIDER`            | `netlify`                                                      |
| `NETLIFY_AUTH_TOKEN`                | Netlify → User settings → Applications → personal access token |
| `NETLIFY_SITE_ID`                   | Project configuration → General → Site information             |
| `NETLIFY_SITE_NAME`                 | the site's `<name>.netlify.app`, used for the customer CNAME   |
| `NEXT_PUBLIC_CUSTOM_DOMAIN_CNAME`   | `<name>.netlify.app` (inlined at build)                        |
| `NEXT_PUBLIC_CUSTOM_DOMAIN_APEX_IP` | `75.2.60.5` (inlined at build)                                 |

Flow: **Add Domain** → `PATCH /sites/{site_id}` adds the domain to
`domain_aliases` → the customer creates the CNAME (`<name>.netlify.app`) or an
apex `A` record (`75.2.60.5`) → **Verify** checks DNS over HTTPS. Netlify has no
ownership TXT record, so the `_vercel` TXT row is hidden when the CNAME target is
not a Vercel one.

### Automatic certificates (Netlify is not Vercel here)

Vercel issues **one certificate per domain** as soon as it is attached, which is
why custom domains "just work" there. Netlify keeps **one certificate per site**
covering the primary domain plus every alias, and adding an alias does **not**
extend it. A domain added before its DNS resolves (the normal SaaS flow: add
first, ask the customer to configure DNS second) therefore sits on Netlify's
shared `*.netlify.app` certificate — Chrome shows _"Your connection is not
private"_ — until someone presses **Renew certificate**.

`HostingProvider.provisionCertificate()` is the API equivalent of that button
(`POST /sites/{id}/ssl/renew`, falling back to `POST /sites/{id}/ssl` when the
site has no certificate yet). Two paths call it:

1. **Verify** — DNS correct but TLS failing and the domain missing from
   `GET /sites/{id}/ssl` → `domains`: the request is submitted immediately and
   the UI reports _"a certificate request has been submitted"_.
2. **`/api/cron/domain-ssl`** (hourly) — re-verifies up to five pending domains,
   so a customer who configures DNS hours later still gets a certificate without
   anyone touching the dashboard.

Guards, because a certificate request is site-wide and rate-limited:

- **Every** attached domain must resolve to Netlify first; one broken alias fails
  the whole Let's Encrypt order, so provisioning is skipped and the blocking
  domain is returned as `blockedBy`.
- A Redis lease (`domain-cert:renew:<site_id>`, 1 h) stops concurrent users and
  cron runs from re-requesting — Let's Encrypt allows 5 duplicate certificates
  per week per name set and 5 failed validations per hostname per hour.
- The cron stops after the first successful request in a run, since one order
  covers every domain on the site. Net effect: at most one renewal per hour,
  batching every domain added in that window.

**Two Netlify constraints to plan around:**

- Aliases live in a single array on the site and Netlify recommends **≤ 50
  aliases per site** ([add a domain alias](https://docs.netlify.com/manage/domains/configure-domains/add-a-domain-alias/));
  its certificate provider also rate-limits bursts. Past that, shard tenants
  across multiple Netlify sites (same repo) or keep bulk custom domains on
  Vercel, which has no practical per-project limit.
- Alias writes are read-modify-write (`GET` site → `PATCH` array), so two
  concurrent **Add Domain** clicks can race. The API already serialises per
  workspace via the quota transaction, but cross-tenant concurrency is possible;
  retry a failed add.

## Geolocation

Click analytics groups by country / city / continent, and the source of that data
is platform-specific. [`src/lib/analytics/geo.ts`](../src/lib/analytics/geo.ts)
reads headers first, in this order:

1. Cloudflare headers (`cf-ipcountry`, `cf-ipcity`, `cf-ipcontinent`) when
   `cf-ray` is present — those are authoritative when Cloudflare proxies.
2. **Netlify's `x-nf-geo`** — a single base64-encoded JSON object
   (`{ city, country: { code, name }, subdivision, latitude, longitude,
timezone }`), the same object Edge Functions expose as `context.geo`.
3. Vercel's `x-vercel-ip-*` headers, kept for the old deployment.

**Why the header alone is not enough:** a short-link click is recorded in Next.js
**middleware**, which Netlify runs as a _framework-generated_ edge function.
Framework edge functions execute **before** user edge functions
([processing order](https://docs.netlify.com/build/edge-functions/declarations/#declaration-processing-order)),
so a custom edge function cannot inject `context.geo` into that request, and the
Next runtime does not forward `context.geo` itself. Depending on the invocation
type, `x-nf-geo` may not be present at all.

So when no header yields a country,
[`src/lib/analytics/geo-lookup.ts`](../src/lib/analytics/geo-lookup.ts) resolves
it from the visitor IP:

| Variable              | Default            | Purpose                                                                                      |
| --------------------- | ------------------ | -------------------------------------------------------------------------------------------- |
| `GEO_LOOKUP_URL`      | `https://ipwho.is` | Any provider exposing `GET <base>/<ip>` → `country_code`, `city`, `region`, `continent_code` |
| `GEO_LOOKUP_DISABLED` | unset              | `1` turns the IP lookup off (unknown geo stays unknown)                                      |

Results are cached in Upstash Redis for **30 days per IP** (`geo:ip:v1:<ip>`), so
the external request happens once per visitor, not once per click. If Redis is
unavailable the lookup still runs, just uncached.

> **Privacy:** the fallback sends the visitor IP to the lookup provider. That is
> a new sub-processor and should be reflected in the privacy policy and in the
> list of third parties — or set `GEO_LOOKUP_DISABLED=1` and put the site behind
> a proxy that adds `cf-ipcountry` (Cloudflare proxy in front of Netlify is the
> usual way to get country codes for free).

Existing rows stay "Unknown": geo is resolved at click time and never
backfilled.

## Cron caveats on Netlify

Scheduled functions call the app's own `/api/cron/*` route, which is
`withCronAuth`-protected (`Authorization: Bearer $CRON_SECRET`).

- The runner aborts at 9 s, just under the default 10 s synchronous function
  timeout. `/api/cron/usage` processes 100 workspaces per batch, so a large
  tenant base may need chunking before it fits.
- If `CRON_SECRET` is missing, the runner logs and returns 500 instead of
  silently calling a 401 endpoint.

## Switching between Vercel and Netlify

Both hosts read the same Git repo, so a switch is **DNS plus env parity**, not a
code change.

**Before you switch (once, now):**

1. Create the Netlify site, set every variable from the list above, add the six
   domain aliases, deploy successfully, and smoke-test
   `https://<site>.netlify.app`, then a `*.netlify.app` alias check with
   `curl -H "Host: app.slugy.co"` (the proxy reads `Host`, so aliases must be
   live before DNS moves).
2. Keep `CRON_SECRET` identical on both hosts.
3. Record current DNS TTLs — lower the `slugy.co` A/CNAME TTL to 300 s before
   the first switch.

**Vercel → Netlify:**

1. Lower the TTL on `slugy.co` and the five subdomain records to 300 s.
2. In Netlify, confirm the production deploy is green and `CRON_SECRET` is set.
3. Point the apex and each subdomain at the Netlify site (Netlify DNS, or a
   CNAME to `<site>.netlify.app`; apex needs ALIAS/ANAME or Netlify DNS).
4. Verify: homepage 200, `app.slugy.co/login` 200, a short link redirect, one
   cron function run from the Netlify UI.
5. Disable the Vercel crons (or the project) so jobs do not run twice.

**Netlify → Vercel:** the reverse. Re-add any customer domains created in the
meantime to the Vercel project, re-point DNS, and re-enable `vercel.json` crons.

**What does not survive a switch:**

| Item                              | Behaviour on Netlify                                                                                                                                |
| --------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| ISR/page cache                    | Cold — pages re-render once; fine, just slower first hit                                                                                            |
| Customer domains already attached | Re-add them on the new host (the DB rows carry over, the platform attachment does not) — switching `CUSTOM_DOMAIN_PROVIDER` changes only _new_ adds |
| Server-side Sentry                | Disabled since the Cloudflare migration; client SDK only                                                                                            |
| Vercel Analytics / Speed Insights | Vercel-only; use Netlify Analytics if needed                                                                                                        |

## Netlify limits worth knowing

- **Plan limits** change often — check `netlify.com/pricing`. The build takes
  ~5 minutes (`next build` + `prisma generate` + the Next runtime), so build
  minutes are the first thing to watch.
- **Function timeout**: synchronous functions default to 10 s on the entry
  tiers and can be raised on paid plans. The analytics export and the cron batch
  routes are the ones to watch; `netlify/lib/cron.mjs` aborts at 9 s.
- **Concurrent builds**: 1 on entry tiers, so a queued deploy waits for the
  running one.

## Troubleshooting

- **`Error: Cannot find module '.next/standalone/...'`** — the Next runtime needs
  `publish = ".next"` in `netlify.toml`; do not set it to `out`.
- **Build fails with `prisma generate` / `PrismaConfigEnvError`** — fixed in
  `prisma.config.ts` (offline commands use a placeholder URL); a build needs no
  database credentials.
- **Every page 500s with `Missing required env var: NEXT_PUBLIC_ROOT_DOMAIN`** —
  the variable was missing at **build** time. `NEXT_PUBLIC_*` is inlined; set it
  in Netlify env vars and redeploy (clearing the build cache).
- **Scheduled function never runs** — schedules deploy only from the production
  branch; check Site configuration → Functions → Scheduled functions for the
  next run time, and that `CRON_SECRET` + `URL` exist.
- **Plugin `@netlify/plugin-nextjs` internal error:
  `ENOENT … .next/server/middleware.js.nft.json`** — an adapter bug that broke
  Next 16 `proxy.ts` on early 5.x releases. Next 16.4.6 does emit that file
  (`middleware.js.nft.json` is in `.next/server/`), so this only appears with an
  old pinned adapter — remove the pin so Netlify installs the current version.
- **Redirects loop between www and apex** — `www` must be a domain alias of the
  same site so `next.config.ts` can 308 it to the apex.
