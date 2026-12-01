/**
 * Shared runner for Netlify Scheduled Functions.
 *
 * Netlify schedules jobs by deploying one function per schedule (see
 * `netlify/functions/cron-*.mjs`) instead of reading a `crons` block from a
 * config file. Each one calls the app's own `/api/cron/*` route with the shared
 * `CRON_SECRET`, which `withCronAuth` accepts as `Authorization: Bearer …`
 * (src/lib/cron-auth.ts).
 *
 * Keep the schedules in sync with `vercel.json`.
 */

const TIMEOUT_MS = 9_000;

export async function runCron(path) {
  const secret = process.env.CRON_SECRET?.trim();
  const base =
    process.env.NEXT_PUBLIC_BASE_URL?.trim() ||
    process.env.URL?.trim() ||
    process.env.DEPLOY_PRIME_URL?.trim();

  if (!secret) {
    console.error(`[cron] CRON_SECRET is not set, skipping ${path}`);
    return new Response(`CRON_SECRET is not set`, { status: 500 });
  }

  if (!base) {
    console.error(
      `[cron] No site URL (URL / DEPLOY_PRIME_URL), skipping ${path}`,
    );
    return new Response(`Site URL is not set`, { status: 500 });
  }

  const target = new URL(path, base).toString();
  const startedAt = Date.now();

  try {
    const response = await fetch(target, {
      method: "GET",
      headers: { authorization: `Bearer ${secret}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const body = await response.text();

    if (!response.ok) {
      console.error(
        `[cron] ${path} failed: ${response.status} ${body.slice(0, 500)}`,
      );
      return new Response(body.slice(0, 500), { status: 502 });
    }

    console.log(`[cron] ${path} ok in ${Date.now() - startedAt}ms`);
    return new Response(JSON.stringify({ ok: true, path }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[cron] ${path} threw: ${message}`);
    return new Response(message, { status: 502 });
  }
}
