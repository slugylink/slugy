import { NextResponse } from "next/server";
import { db } from "@/server/db";
import { downgradeToBasicLimits } from "@/lib/subscription/basic-entitlement";
import { revalidateSubscriptionCache } from "@/lib/subscription/limits-sync";
import { withCronAuth } from "@/lib/cron-auth";

const BATCH_SIZE = 100;

/**
 * How long a lapsed paid period is tolerated before the row is force-ended.
 * Renewal webhooks regularly land minutes after `periodEnd` (Polar retries), so
 * ending rows immediately would downgrade customers on renewal day; but a
 * missed delivery must not leave someone on Pro forever either.
 */
const GRACE_MS = 24 * 60 * 60 * 1000;

/**
 * Ends canceled Pro subscriptions whose paid period has elapsed.
 * Downgrades limits to Basic so unpaid Pro caps cannot linger.
 */
async function handler() {
  try {
    console.log(
      "[Subscription Renewal] Starting subscription renewal cron job",
    );

    const now = new Date();
    const graceCutoff = new Date(now.getTime() - GRACE_MS);
    let expiredTotal = 0;
    let cursor: string | undefined;

    // Cursor pagination â€” skip+mutate would skip rows as the result set shrinks.
    for (;;) {
      const batch = await db.subscription.findMany({
        take: BATCH_SIZE,
        ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
        where: {
          status: "active",
          OR: [
            { cancelAtPeriodEnd: true, periodEnd: { lte: now } },
            { cancelAtPeriodEnd: false, periodEnd: { lte: graceCutoff } },
          ],
        },
        orderBy: { id: "asc" },
        select: {
          id: true,
          referenceId: true,
          canceledAt: true,
        },
      });

      if (batch.length === 0) break;

      for (const subscription of batch) {
        await downgradeToBasicLimits({
          subscriptionId: subscription.id,
          canceledAt: subscription.canceledAt ?? now,
        });
        expiredTotal++;
        console.log(
          `[Subscription Renewal] Ended subscription ${subscription.id} for user ${subscription.referenceId}`,
        );
      }

      cursor = batch[batch.length - 1]?.id;
      if (batch.length < BATCH_SIZE) break;
    }

    await revalidateSubscriptionCache();

    console.log(`[Subscription Renewal] Completed - Ended: ${expiredTotal}`);

    return NextResponse.json({
      message: "Subscription renewal cron job completed",
      expired: expiredTotal,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[Subscription Renewal] Error in cron job:", error);
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    );
  }
}

export const POST = withCronAuth(handler);
// Vercel Cron invokes GET; QStash invokes POST. Both share the same auth.
export const GET = withCronAuth(handler);
