import { db } from "@/server/db";
import { syncUserLimits } from "@/lib/subscription/limits-sync";
import { FREE_PLAN, toPlanSeed } from "@/constants/data/price";

/** Plans that must never be replaced by a self-heal Free row. */
const PAID_PLAN_TYPES = new Set(["basic", "pro", "growth", "premium"]);

/**
 * Self-healing seed: the plans table must contain a free row for signup /
 * onboarding / downgrade paths. If a fresh DB was never seeded, create it
 * from code constants instead of failing the whole flow.
 */
export async function ensureFreePlanRow(): Promise<string | null> {
  const existing = await db.plan.findFirst({
    where: { planType: "free" },
    select: { id: true },
  });
  if (existing) return existing.id;

  try {
    const created = await db.plan.create({ data: toPlanSeed(FREE_PLAN) });
    return created.id;
  } catch {
    // Race with a concurrent seeder — re-read.
    const retry = await db.plan.findFirst({
      where: { planType: "free" },
      select: { id: true },
    });
    return retry?.id ?? null;
  }
}
/**
 * Idempotent Free ($0) entitlement. Creates the subscription row on first
 * call (signup, onboarding, or any limit check) and tops up limits.
 * Never touches an existing active/trialing paid subscription.
 */
export async function ensureFreeSubscription(userId: string) {
  const existing = await db.subscription.findUnique({
    where: { referenceId: userId },
    select: {
      id: true,
      status: true,
      periodStart: true,
      periodEnd: true,
      plan: { select: { planType: true } },
    },
  });

  const status = existing?.status?.toLowerCase() ?? "";
  const planType = existing?.plan.planType?.toLowerCase();
  const hasPaidPlan = Boolean(planType && PAID_PLAN_TYPES.has(planType));

  // Never rewrite a paid entitlement from a self-heal path.
  //
  // Callers reach here whenever `getSubscriptionWithPlan` fails, and that
  // helper returns the same shape for "no subscription" and for a transient
  // database/Polar error. Overwriting in the error case silently downgraded a
  // paying customer, nulled their Polar `subscriptionId` and reset every
  // workspace cap to Free — so a paid plan that is active or still inside its
  // paid period (including a grace/past_due period) is left untouched.
  if (
    existing &&
    hasPaidPlan &&
    (["active", "trialing"].includes(status) || existing.periodEnd > new Date())
  ) {
    return { success: true as const, created: false };
  }

  const freePlan = await db.plan.findFirst({
    where: { planType: "free" },
    select: { id: true },
  });
  const freePlanId = freePlan?.id ?? (await ensureFreePlanRow());
  if (!freePlanId) {
    console.error("[Free Entitlement] Free plan row missing from DB");
    return { success: false as const, created: false };
  }

  const periodStart = new Date();
  const periodEnd = new Date(periodStart);
  periodEnd.setFullYear(periodEnd.getFullYear() + 100);

  await db.subscription.upsert({
    where: { referenceId: userId },
    create: {
      referenceId: userId,
      planId: freePlanId,
      status: "active",
      provider: "internal",
      periodStart,
      periodEnd,
      billingInterval: "month",
      cancelAtPeriodEnd: false,
      canceledAt: null,
      subscriptionId: null,
    },
    update: {
      planId: freePlanId,
      status: "active",
      provider: "internal",
      periodStart,
      periodEnd,
      cancelAtPeriodEnd: false,
      canceledAt: null,
      subscriptionId: null,
    },
  });

  await syncUserLimits(userId, "free");
  return { success: true as const, created: true };
}
