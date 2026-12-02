import { NextResponse } from "next/server";
import { db } from "@/server/db";
import { withCronAuth } from "@/lib/cron-auth";
import {
  checkCustomDomainDns,
  getDomainProvider,
  verifyCustomDomain,
} from "@/lib/domain-utils";

/**
 * Certificate sweep for pending custom domains.
 *
 * Netlify keeps one certificate per site and adding an alias does not extend
 * it. Because a domain is always added before the customer configures DNS, the
 * certificate order cannot include it at add time — this job re-verifies
 * pending domains and asks the provider to re-issue the site certificate once
 * their DNS resolves, so no one has to press "Renew certificate" by hand.
 *
 * `verifyCustomDomain` already debounces certificate requests per site, and the
 * loop stops after the first request because provisioning is site-wide.
 */

const BATCH_SIZE = 5;

async function handler() {
  try {
    const provider = getDomainProvider();

    const pending = await db.customDomain.findMany({
      where: {
        OR: [{ verified: false }, { sslEnabled: false }],
      },
      orderBy: { lastChecked: "asc" },
      take: BATCH_SIZE,
      select: { id: true, domain: true },
    });

    if (pending.length === 0) {
      return NextResponse.json({
        provider: provider.id,
        checked: 0,
        results: [],
      });
    }

    const results: Array<{
      domain: string;
      dnsConfigured: boolean;
      verified: boolean;
      error?: string;
    }> = [];

    let certificateRequested = false;

    for (const row of pending) {
      // DNS first: it is cheap and decides whether verification can help yet.
      const dns = await checkCustomDomainDns(row.domain);

      let verified = false;
      let error: string | undefined;

      if (dns.configured) {
        const result = await verifyCustomDomain(row.domain);
        verified = result.verified;
        error = result.error;
        if (!verified && /certificate request/i.test(error ?? "")) {
          certificateRequested = true;
        }
      } else {
        error = dns.error;
      }

      await db.customDomain.update({
        where: { id: row.id },
        data: {
          dnsConfigured: dns.configured,
          verified,
          sslEnabled: verified && dns.configured,
          lastChecked: new Date(),
        },
      });

      results.push({
        domain: row.domain,
        dnsConfigured: dns.configured,
        verified,
        error,
      });

      // One certificate order covers every domain on the site.
      if (certificateRequested) break;
    }

    return NextResponse.json({
      provider: provider.id,
      checked: results.length,
      certificateRequested,
      results,
    });
  } catch (error) {
    console.error("[domain-ssl cron]", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

export const POST = withCronAuth(handler);
// Vercel Cron invokes GET; Netlify Scheduled Functions and QStash invoke POST.
export const GET = withCronAuth(handler);
