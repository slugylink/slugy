/**
 * Exact origins allowed for auth flows (OAuth callbacks, magic links,
 * session cookies). Exact-match only — never a wildcard — so a compromised
 * subdomain can't mint sessions for the app.
 */
const PROD_ORIGINS = [
  "https://slugy.co",
  "https://app.slugy.co",
  "https://bio.slugy.co",
  "https://admin.slugy.co",
];

const DEV_ORIGINS = [
  "http://localhost:3000",
  "http://app.localhost:3000",
  "http://bio.localhost:3000",
  "http://admin.localhost:3000",
];

/**
 * Preview deployments get a unique exact origin so OAuth/magic-link work on
 * previews without opening auth to every *.workers.dev / *.vercel.app /
 * *.netlify.app subdomain. Cloudflare preview builds set CF_PREVIEW_URL
 * (hostname only), Vercel sets VERCEL_URL, Netlify sets DEPLOY_PRIME_URL
 * (full URL — the scheme is stripped below).
 */
function previewOrigin(): string[] {
  const url =
    process.env.CF_PREVIEW_URL?.trim() ||
    process.env.VERCEL_URL?.trim() ||
    process.env.DEPLOY_PRIME_URL?.trim();
  if (!url) return [];
  return [`https://${url.replace(/^https?:\/\//, "")}`];
}

export const origins = [
  ...PROD_ORIGINS,
  ...previewOrigin(),
  // Localhost entries are harmless in production (exact-match, unreachable
  // from real browsers) and required for `next dev` + subdomains locally.
  ...DEV_ORIGINS,
];
