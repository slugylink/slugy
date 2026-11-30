import { after } from "next/server";

/**
 * Portable replacement for `waitUntil` from `@vercel/functions`.
 *
 * On Vercel that helper is wired to the platform request context. On
 * Cloudflare Workers `@vercel/functions` resolves to a no-op context, so
 * background work (click analytics, cache refreshes, webhook delivery) was
 * silently being dropped when the response finished.
 *
 * `after()` is supported by both Next.js (Node runtime) and the
 * `@opennextjs/cloudflare` adapter, which maps it to `ctx.waitUntil`.
 *
 * Call this from any request scope: route handlers, server actions, server
 * components, or `proxy.ts`. Outside a request (scripts, tests) the task is
 * still started, we just cannot guarantee it survives the process.
 */
export function waitUntil(promise: Promise<unknown>): void {
  const guarded = Promise.resolve(promise).catch((error) => {
    console.error("[background] task failed:", error);
  });

  try {
    after(() => guarded);
  } catch {
    // Not inside a Next.js request scope — fire and forget.
  }
}
