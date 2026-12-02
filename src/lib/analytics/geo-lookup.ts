import { redis } from "@/lib/redis";

/**
 * IP â†’ geolocation fallback.
 *
 * Netlify's geolocation lives on `context.geo` inside Edge Functions and on the
 * `x-nf-geo` header for function invocations. Neither is guaranteed to reach
 * Next.js **middleware** (which is where a short-link click is recorded and
 * where geo-targeting picks a destination), so when no platform header carries
 * a country we resolve it from the visitor IP ourselves.
 *
 * Results are cached in Upstash for 30 days per IP, so the external call only
 * happens once per visitor. Set `GEO_LOOKUP_DISABLED=1` to opt out (geo then
 * stays "unknown" unless the platform headers are present) or `GEO_LOOKUP_URL`
 * to point at another provider that accepts `GET <base>/<ip>` and returns
 * `country_code` / `city` / `region` / `continent_code` (the default is
 * ipwho.is, which needs no key).
 */

const CACHE_PREFIX = "geo:ip:v1:";
const CACHE_TTL_SECONDS = 60 * 60 * 24 * 30; // 30 days for a hit
const MISS_TTL_SECONDS = 60 * 60 * 24; // 1 day for "could not resolve"
const LOOKUP_TIMEOUT_MS = 1000;
const DEFAULT_LOOKUP_BASE = "https://ipwho.is";

export interface IpGeo {
  countryCode?: string;
  city?: string;
  region?: string;
  continentCode?: string;
}

interface IpWhoResponse {
  success?: boolean;
  country_code?: string;
  city?: string;
  region?: string;
  continent_code?: string;
}

/** Skip lookups for addresses that cannot belong to a visitor. */
function isPublicIp(ip: string): boolean {
  if (!ip || ip === "unknown" || ip === "::1") return false;
  if (!/^[0-9a-fA-F:.]{3,45}$/.test(ip)) return false;
  if (
    ip.startsWith("127.") ||
    ip.startsWith("10.") ||
    ip.startsWith("192.168.")
  )
    return false;
  if (ip.startsWith("169.254.") || ip.startsWith("0.")) return false;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return false;
  if (ip.startsWith("fc") || ip.startsWith("fd") || ip.startsWith("fe80"))
    return false;
  return true;
}

async function remember(key: string, value: IpGeo | "none", ttl: number) {
  try {
    await redis.set(key, value, { ex: ttl });
  } catch {
    // Cache is best-effort; a lookup failure must never break a redirect.
  }
}

export async function lookupIpGeo(ip: string): Promise<IpGeo | null> {
  if (process.env.GEO_LOOKUP_DISABLED === "1") return null;
  if (!isPublicIp(ip)) return null;

  const key = `${CACHE_PREFIX}${ip}`;

  try {
    const cached = await redis.get<IpGeo | "none">(key);
    if (cached === "none") return null;
    if (cached && typeof cached === "object") return cached;
  } catch {
    // Fall through to the live lookup.
  }

  const base = (
    process.env.GEO_LOOKUP_URL?.trim() || DEFAULT_LOOKUP_BASE
  ).replace(/\/$/, "");

  try {
    const response = await fetch(`${base}/${encodeURIComponent(ip)}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
    });

    if (!response.ok) {
      await remember(key, "none", MISS_TTL_SECONDS);
      return null;
    }

    const data = (await response.json()) as IpWhoResponse;
    if (data.success === false || !data.country_code) {
      await remember(key, "none", MISS_TTL_SECONDS);
      return null;
    }

    const geo: IpGeo = {
      countryCode: data.country_code,
      city: data.city,
      region: data.region,
      continentCode: data.continent_code,
    };

    await remember(key, geo, CACHE_TTL_SECONDS);
    return geo;
  } catch {
    return null;
  }
}
