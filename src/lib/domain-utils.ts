import { db } from "@/server/db";
import {
  addCustomDomain,
  checkCustomDomainDns,
  getDnsInstructions,
  getDomainProvider,
  removeCustomDomain,
  verifyCustomDomain,
} from "@/lib/domains/provider";

/**
 * Provider-neutral helpers for customer domains.
 *
 * The active platform is chosen in `@/lib/domains/provider` (Vercel or
 * Netlify), so callers must not assume Vercel. The `*ToVercel` aliases are kept
 * only for older imports — prefer the neutral names.
 */

export {
  addCustomDomain,
  removeCustomDomain,
  verifyCustomDomain,
  checkCustomDomainDns,
  getDnsInstructions,
  getDomainProvider,
};

/** @deprecated use the provider-neutral names above. */
export const addDomainToVercel = addCustomDomain;
/** @deprecated use the provider-neutral names above. */
export const removeDomainFromVercel = removeCustomDomain;
/** @deprecated use the provider-neutral names above. */
export const verifyDomainOnVercel = verifyCustomDomain;
/** @deprecated use the provider-neutral names above. */
export const checkDnsConfiguration = checkCustomDomainDns;

/**
 * Validate domain format
 */
export function validateDomain(domain: string): {
  valid: boolean;
  error?: string;
} {
  const cleanDomain = domain.replace(/^https?:\/\//, "").replace(/\/$/, "");

  const domainRegex =
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/i;

  if (!domainRegex.test(cleanDomain)) {
    return { valid: false, error: "Invalid domain format" };
  }

  if (
    cleanDomain.includes("localhost") ||
    /^(\d{1,3}\.){3}\d{1,3}$/.test(cleanDomain)
  ) {
    return { valid: false, error: "Cannot use localhost or IP addresses" };
  }

  return { valid: true };
}

/**
 * Check if domain is already in use
 */
export async function isDomainInUse(domain: string): Promise<boolean> {
  try {
    const existing = await db.customDomain.findUnique({
      where: { domain },
    });
    return !!existing;
  } catch (error) {
    console.error("Error checking domain usage:", error);
    return false;
  }
}
