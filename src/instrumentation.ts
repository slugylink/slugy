/**
 * Server-side Sentry is intentionally not initialized.
 *
 * `@sentry/nextjs` server/edge SDKs depend on OpenTelemetry + Node internals
 * that are not supported on Cloudflare Workers, and pulling them into the
 * server bundle duplicated ~4.5 MiB (gzipped) across route chunks — enough to
 * blow past the 10 MiB Worker limit.
 *
 * Browser error reporting still works via `instrumentation-client.ts`.
 * For server errors on Workers, use `@sentry/cloudflare` in `custom-worker.ts`
 * or ship logs with `observability.enabled` in `wrangler.jsonc`.
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    // Fail fast on missing/invalid env (DATABASE_URL, BETTER_AUTH_SECRET,
    // production provider keys) instead of crashing at first request.
    await import("@/lib/env");
  }
}
