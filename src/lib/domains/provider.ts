/**
 * Custom-domain provisioning, abstracted over the hosting provider.
 *
 * A customer domain only works once the *platform* knows about it: Vercel
 * attaches it to the project, Netlify attaches it to the site as a domain
 * alias. Both then issue TLS automatically once DNS points at them. The app's
 * own routing (`src/proxy.ts` reads `Host`) is provider-agnostic.
 *
 * The active provider is picked with `CUSTOM_DOMAIN_PROVIDER` (vercel|netlify)
 * and falls back to whichever credentials are present, so moving between the
 * two hosts does not need a code change.
 *
 * Netlify caveat: aliases are one array on the site, and Netlify recommends no
 * more than ~50 aliases per site (its certificate provider also rate-limits
 * bursts). Past that, split tenants across sites.
 */

import { redis } from "@/lib/redis";

export type DomainProviderId = "vercel" | "netlify";

export interface DnsInstructions {
  /** CNAME target for subdomains (`go.customer.com` → this). */
  cname: string;
  /** Anycast IP for apex A records, when the provider supports one. */
  apexIp?: string;
}

export interface ProviderResult {
  success: boolean;
  error?: string;
}

export interface AddDomainResult extends ProviderResult {
  verificationRecord?: { type: string; name: string; value: string };
}

export interface VerifyDomainResult extends ProviderResult {
  verified: boolean;
}

export interface DnsCheckResult extends ProviderResult {
  configured: boolean;
}

export interface CertificateInfo {
  /** Domains currently covered by the site certificate. */
  domains: string[];
  state?: string;
  expiresAt?: string;
}

export interface ProvisionResult extends ProviderResult {
  /** Domain whose DNS blocks the (site-wide) certificate order, if any. */
  blockedBy?: string;
}

export interface HostingProvider {
  id: DomainProviderId;
  label: string;
  isConfigured(): boolean;
  dnsInstructions(): DnsInstructions;
  add(domain: string): Promise<AddDomainResult>;
  remove(domain: string): Promise<ProviderResult>;
  verify(domain: string): Promise<VerifyDomainResult>;
  checkDns(domain: string): Promise<DnsCheckResult>;
  /** Providers with site-wide certificates (Netlify) expose the coverage. */
  certificate?: () => Promise<CertificateInfo | null>;
  /** Ask the provider to (re)issue the site certificate. Debounced. */
  provisionCertificate?: () => Promise<ProvisionResult>;
}

const NETLIFY_API = "https://api.netlify.com/api/v1";
const VERCEL_API = "https://api.vercel.com";

/** Netlify's anycast addresses for apex A records. */
const NETLIFY_APEX_IPS = ["75.2.60.5", "75.2.70.75"];
/** Vercel's anycast address for apex A records. */
const VERCEL_APEX_IP = "76.76.21.21";

/** CNAME/A targets shown to customers. Override per host with env vars. */
const CNAME_TARGET = process.env.NEXT_PUBLIC_CUSTOM_DOMAIN_CNAME?.trim();
const APEX_IP = process.env.NEXT_PUBLIC_CUSTOM_DOMAIN_APEX_IP?.trim();

async function readJson<T>(response: Response): Promise<T | null> {
  try {
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

// ───────────────────────────── Vercel ─────────────────────────────

function vercelCredentials() {
  const token = process.env.VERCEL_TOKEN;
  const projectId = process.env.VERCEL_PROJECT_ID;
  const teamId = process.env.VERCEL_TEAM_ID;
  if (!token || !projectId || !teamId) {
    throw new Error("Vercel credentials not configured");
  }
  return { token, projectId, teamId };
}

const vercel: HostingProvider = {
  id: "vercel",
  label: "Vercel",
  isConfigured: () =>
    Boolean(
      process.env.VERCEL_TOKEN &&
        process.env.VERCEL_PROJECT_ID &&
        process.env.VERCEL_TEAM_ID,
    ),
  dnsInstructions: () => ({
    cname: CNAME_TARGET || "cname.vercel-dns.com",
    apexIp: APEX_IP || VERCEL_APEX_IP,
  }),

  async add(domain) {
    try {
      const { token, projectId, teamId } = vercelCredentials();
      const response = await fetch(
        `${VERCEL_API}/v10/projects/${projectId}/domains?teamId=${teamId}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ name: domain }),
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await readJson<{
        error?: { message?: string };
        verification?: Array<{ type: string; domain: string; value: string }>;
      }>(response);

      if (!response.ok) {
        return {
          success: false,
          error: data?.error?.message || "Failed to add domain to Vercel",
        };
      }

      const txt = data?.verification?.find((entry) => entry.type === "TXT");
      return {
        success: true,
        verificationRecord: txt
          ? { type: txt.type, name: txt.domain, value: txt.value }
          : undefined,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to add domain",
      };
    }
  },

  async remove(domain) {
    try {
      const { token, projectId, teamId } = vercelCredentials();
      const response = await fetch(
        `${VERCEL_API}/v9/projects/${projectId}/domains/${domain}?teamId=${teamId}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(15000),
        },
      );
      if (!response.ok) {
        const data = await readJson<{ error?: { message?: string } }>(response);
        return {
          success: false,
          error: data?.error?.message || "Failed to remove domain from Vercel",
        };
      }
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to remove domain",
      };
    }
  },

  async verify(domain) {
    try {
      const { token, projectId, teamId } = vercelCredentials();
      const response = await fetch(
        `${VERCEL_API}/v9/projects/${projectId}/domains/${domain}/verify?teamId=${teamId}`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(15000),
        },
      );
      const data = await readJson<{
        verified?: boolean;
        error?: { message?: string };
      }>(response);

      if (!response.ok) {
        return {
          success: false,
          verified: false,
          error: data?.error?.message || "Failed to verify domain on Vercel",
        };
      }
      if (data?.verified !== true) {
        return { success: true, verified: false };
      }

      // Vercel reports ownership separately from certificate issuance; only
      // claim the domain is usable once TLS actually terminates for it.
      const tls = await probeTls(domain);
      if (!tls.ok) {
        return {
          success: true,
          verified: false,
          error:
            `Vercel accepted ${domain}, but TLS is not ready yet (${tls.reason}). ` +
            "Wait for the certificate to be issued, then verify again.",
        };
      }

      return { success: true, verified: true };
    } catch (error) {
      return {
        success: false,
        verified: false,
        error:
          error instanceof Error ? error.message : "Failed to verify domain",
      };
    }
  },

  async checkDns(domain) {
    // Vercel's own config endpoint is authoritative for SSL/verification.
    let misconfigured: boolean | null = null;
    try {
      const { token, teamId } = vercelCredentials();
      const response = await fetch(
        `${VERCEL_API}/v6/domains/${encodeURIComponent(domain)}/config?teamId=${teamId}`,
        {
          headers: { Authorization: `Bearer ${token}` },
          signal: AbortSignal.timeout(10000),
        },
      );
      if (response.ok) {
        const config = await readJson<{ misconfigured?: boolean }>(response);
        if (typeof config?.misconfigured === "boolean") {
          misconfigured = config.misconfigured;
        }
      }
    } catch {
      // Fall through to the DNS-only verdict.
    }

    const dns = await resolveDns(domain, {
      cnameSuffixes: ["vercel-dns.com"],
      aRecords: [APEX_IP || VERCEL_APEX_IP],
    });

    const instructions = vercel.dnsInstructions();

    if (misconfigured === true) {
      return {
        success: true,
        configured: false,
        error:
          `Vercel reports this domain as misconfigured. Point its CNAME to ` +
          `${instructions.cname}` +
          (instructions.apexIp
            ? ` (or its apex A record to ${instructions.apexIp}).`
            : "."),
      };
    }

    if (!dns.matches) {
      return {
        success: true,
        configured: false,
        error:
          `DNS does not point to Vercel yet. Add a CNAME to ${instructions.cname}` +
          (instructions.apexIp
            ? ` (or an apex A record to ${instructions.apexIp})`
            : "") +
          " and retry.",
      };
    }

    return { success: true, configured: true };
  },
};

// ───────────────────────────── Netlify ─────────────────────────────

function netlifyCredentials() {
  const token = process.env.NETLIFY_AUTH_TOKEN;
  const siteId = process.env.NETLIFY_SITE_ID;
  if (!token || !siteId) {
    throw new Error(
      "Netlify credentials not configured (NETLIFY_AUTH_TOKEN, NETLIFY_SITE_ID)",
    );
  }
  return { token, siteId };
}

interface NetlifySite {
  name?: string;
  default_domain?: string;
  custom_domain?: string | null;
  domain_aliases?: string[];
}

async function netlifySite(token: string, siteId: string) {
  const response = await fetch(`${NETLIFY_API}/sites/${siteId}`, {
    headers: { Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) {
    throw new Error(`Netlify site lookup failed (${response.status})`);
  }
  return (await response.json()) as NetlifySite;
}

/**
 * Confirm a hostname actually completes a TLS handshake.
 *
 * DNS pointing at the platform is not enough: until the platform issues a
 * certificate, the browser gets `ERR_TLS_CERT_ALTNAME_INVALID` against a
 * wildcard default cert and shows "Your connection is not private". A domain is
 * only usable when this succeeds, so it gates the "Active" badge.
 */
async function probeTls(domain: string): Promise<{
  ok: boolean;
  reason?: string;
}> {
  try {
    await fetch(`https://${domain}/`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(10000),
    });
    return { ok: true };
  } catch (error) {
    const cause = (error as { cause?: { code?: string; message?: string } })
      .cause;
    return {
      ok: false,
      reason: cause?.code ?? cause?.message ?? "TLS handshake failed",
    };
  }
}

/** Netlify attaches extra domains as one array — read, modify, write. */
async function netlifySetAliases(
  token: string,
  siteId: string,
  aliases: string[],
) {
  const response = await fetch(`${NETLIFY_API}/sites/${siteId}`, {
    method: "PATCH",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ domain_aliases: aliases }),
    signal: AbortSignal.timeout(15000),
  });
  const data = await readJson<{ message?: string }>(response);
  if (!response.ok) {
    throw new Error(
      data?.message || `Netlify update failed (${response.status})`,
    );
  }
}

const netlify: HostingProvider = {
  id: "netlify",
  label: "Netlify",
  isConfigured: () =>
    Boolean(process.env.NETLIFY_AUTH_TOKEN && process.env.NETLIFY_SITE_ID),
  dnsInstructions: () => ({
    cname:
      CNAME_TARGET ||
      (process.env.NETLIFY_SITE_NAME
        ? `${process.env.NETLIFY_SITE_NAME}.netlify.app`
        : "<your-site>.netlify.app"),
    apexIp: APEX_IP || NETLIFY_APEX_IPS[0],
  }),

  async add(domain) {
    try {
      const { token, siteId } = netlifyCredentials();
      const site = await netlifySite(token, siteId);
      const aliases = site.domain_aliases ?? [];

      if (site.custom_domain === domain || aliases.includes(domain)) {
        return { success: true };
      }

      await netlifySetAliases(token, siteId, [...aliases, domain]);
      // Netlify has no TXT ownership record: it validates by DNS + serves the
      // site, then issues the certificate on its own.
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : "Failed to add domain",
      };
    }
  },

  async remove(domain) {
    try {
      const { token, siteId } = netlifyCredentials();
      const site = await netlifySite(token, siteId);
      const aliases = (site.domain_aliases ?? []).filter(
        (alias) => alias !== domain,
      );
      await netlifySetAliases(token, siteId, aliases);
      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Failed to remove domain",
      };
    }
  },

  async verify(domain) {
    try {
      const { token, siteId } = netlifyCredentials();
      const site = await netlifySite(token, siteId);
      const attached =
        site.custom_domain === domain ||
        (site.domain_aliases ?? []).includes(domain);

      if (!attached) {
        return {
          success: false,
          verified: false,
          error:
            "Domain is not attached to the Netlify site yet. Re-add it, then retry.",
        };
      }

      const dns = await netlify.checkDns(domain);
      if (!dns.configured) {
        return { success: true, verified: false, error: dns.error };
      }

      // DNS is right; the domain is only usable once Netlify has issued a
      // certificate for it (otherwise the browser shows a TLS name mismatch).
      const tls = await probeTls(domain);
      if (tls.ok) return { success: true, verified: true };

      // Netlify certificates are per-site: when this alias is missing from the
      // current certificate, ask for a re-issue instead of telling the customer
      // to wait for something that will never happen on its own.
      const cert = await netlify.certificate?.();
      if (cert && !cert.domains.includes(domain)) {
        const provisioning = await netlify.provisionCertificate?.();
        if (provisioning?.success) {
          return {
            success: true,
            verified: false,
            error: `DNS is correct. A certificate request for ${domain} has been submitted — it usually lands within a few minutes, then verify again.`,
          };
        }
        return {
          success: true,
          verified: false,
          error:
            provisioning?.error ??
            `DNS is correct, but Netlify has not issued a certificate for ${domain} yet.`,
        };
      }

      return {
        success: true,
        verified: false,
        error:
          `DNS points at Netlify and the certificate covers ${domain}, but the TLS handshake still fails (${tls.reason}). ` +
          "Wait for the certificate to propagate, then verify again.",
      };
    } catch (error) {
      return {
        success: false,
        verified: false,
        error:
          error instanceof Error ? error.message : "Failed to verify domain",
      };
    }
  },

  async checkDns(domain) {
    const instructions = netlify.dnsInstructions();
    const dns = await resolveDns(domain, {
      cnameSuffixes: ["netlify.app", "netlify.com"],
      aRecords: [instructions.apexIp].filter(Boolean) as string[],
    });

    if (dns.matches) return { success: true, configured: true };

    return {
      success: true,
      configured: false,
      error:
        `DNS does not point to Netlify yet. Add a CNAME from ${domain} to ` +
        `${instructions.cname}, or an apex A record to ${instructions.apexIp}, ` +
        "then retry. Netlify issues the certificate after DNS resolves.",
    };
  },

  /**
   * Netlify keeps ONE certificate per site covering the primary domain plus
   * every alias. Adding an alias does not extend the existing certificate, so a
   * domain added before its DNS resolves (the normal SaaS flow: add → ask the
   * customer to configure DNS) stays out of the cert until it is re-issued.
   */
  async certificate() {
    try {
      const { token, siteId } = netlifyCredentials();
      const response = await fetch(`${NETLIFY_API}/sites/${siteId}/ssl`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) return null;

      const data = await readJson<{
        domains?: string[];
        state?: string;
        expires_at?: string;
      }>(response);
      if (!data) return null;

      return {
        domains: data.domains ?? [],
        state: data.state,
        expiresAt: data.expires_at,
      };
    } catch {
      return null;
    }
  },

  /**
   * Re-issue the site certificate — the API equivalent of the dashboard's
   * "Renew certificate" button (`POST /sites/{id}/ssl/renew`; falls back to the
   * create endpoint when the site has no certificate yet).
   *
   * Only safe when every attached domain resolves to Netlify: Let's Encrypt
   * fails the whole order if one identifier cannot be validated, which would
   * strand every pending customer domain. A Redis lease stops concurrent users
   * and cron runs from burning the duplicate-certificate rate limit.
   */
  async provisionCertificate() {
    try {
      const creds = netlifyCredentials();
      const site = await netlifySite(creds.token, creds.siteId);

      const attached = Array.from(
        new Set(
          [site.custom_domain, ...(site.domain_aliases ?? [])].filter(
            (value): value is string => Boolean(value),
          ),
        ),
      );

      for (const domain of attached) {
        const dns = await netlify.checkDns(domain);
        if (!dns.configured) {
          return {
            success: false,
            blockedBy: domain,
            error: `${domain} does not resolve to Netlify yet, so a certificate order would fail for the whole site.`,
          };
        }
      }

      const leaseKey = `domain-cert:renew:${creds.siteId}`;
      try {
        const leased = await redis.get<string>(leaseKey);
        if (leased) {
          return {
            success: false,
            error:
              "A certificate renewal was requested recently; try again later.",
          };
        }
        await redis.set(leaseKey, new Date().toISOString(), { ex: 3600 });
      } catch {
        // Redis is best-effort: Netlify still rate-limits serverside.
      }

      let response = await fetch(
        `${NETLIFY_API}/sites/${creds.siteId}/ssl/renew`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${creds.token}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(20000),
        },
      );

      if (response.status === 404) {
        response = await fetch(`${NETLIFY_API}/sites/${creds.siteId}/ssl`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${creds.token}`,
            "Content-Type": "application/json",
          },
          signal: AbortSignal.timeout(20000),
        });
      }

      if (!response.ok) {
        const data = await readJson<{ message?: string }>(response);
        return {
          success: false,
          error:
            data?.message || `Certificate request failed (${response.status})`,
        };
      }

      return { success: true };
    } catch (error) {
      return {
        success: false,
        error:
          error instanceof Error ? error.message : "Certificate request failed",
      };
    }
  },
};

// ───────────────────────────── Shared ─────────────────────────────

/**
 * Resolve a hostname's CNAME/A records over DNS-over-HTTPS. Google's resolver
 * is used because it works from Workers, Node and the browser alike.
 */
async function resolveDns(
  domain: string,
  expected: { cnameSuffixes: string[]; aRecords: string[] },
): Promise<{ matches: boolean }> {
  const query = async (type: "CNAME" | "A") => {
    try {
      const response = await fetch(
        `https://dns.google/resolve?name=${encodeURIComponent(domain)}&type=${type}`,
        { signal: AbortSignal.timeout(10000) },
      );
      if (!response.ok) return [] as string[];
      const data = (await response.json()) as {
        Answer?: Array<{ type: number; data: string }>;
      };
      const wanted = type === "CNAME" ? 5 : 1;
      return (data.Answer ?? [])
        .filter((answer) => answer.type === wanted)
        .map((answer) => answer.data.trim());
    } catch {
      return [] as string[];
    }
  };

  const cnames = await query("CNAME");
  const cnameMatch = cnames.some((value) =>
    expected.cnameSuffixes.some((suffix) =>
      new RegExp(`(^|\\.)${suffix.replace(/\./g, "\\.")}\\.?$`, "i").test(
        value,
      ),
    ),
  );
  if (cnameMatch) return { matches: true };

  const addresses = await query("A");
  return {
    matches: addresses.some((address) => expected.aRecords.includes(address)),
  };
}

function resolveProvider(): HostingProvider {
  const explicit = process.env.CUSTOM_DOMAIN_PROVIDER?.trim().toLowerCase();
  if (explicit === "netlify") return netlify;
  if (explicit === "vercel") return vercel;
  // No explicit choice: use whichever credentials are configured.
  if (netlify.isConfigured()) return netlify;
  return vercel;
}

export function getDomainProvider(): HostingProvider {
  return resolveProvider();
}

export const addCustomDomain = (domain: string) =>
  getDomainProvider().add(domain);
export const removeCustomDomain = (domain: string) =>
  getDomainProvider().remove(domain);
export const verifyCustomDomain = (domain: string) =>
  getDomainProvider().verify(domain);
export const checkCustomDomainDns = (domain: string) =>
  getDomainProvider().checkDns(domain);

/** DNS records to show customers for the active provider. */
export function getDnsInstructions(): DnsInstructions {
  return getDomainProvider().dnsInstructions();
}
