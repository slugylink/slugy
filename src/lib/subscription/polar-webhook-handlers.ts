import type { PlanType } from "@prisma/client";
import { db } from "@/server/db";
import {
  syncUserLimits,
  revalidateSubscriptionCache,
} from "@/lib/subscription/limits-sync";
import {
  BASIC_PLAN,
  GROWTH_PLAN,
  PREMIUM_PLAN,
  PRO_PLAN,
  toPlanSeed,
  type Plan as PlanSeed,
} from "@/constants/data/price";
import { polarClient } from "@/lib/polar";
import {
  activateBasicEntitlement,
  downgradeToBasicLimits,
} from "@/lib/subscription/basic-entitlement";
import {
  subscriptionWithPlanSelect,
  syncSubscriptionFromPolar,
  isLifetimeBillingPeriod,
  getPlanTypeByProductName,
} from "@/lib/subscription/reconcile";

export const LOG_PREFIX = "[Polar]";

/**
 * Plan rows are normally seeded by `prisma db seed`, but a fresh or partially
 * seeded database must not swallow a real payment. When a webhook resolves a
 * plan type that has no row, create it from the code constants (the same
 * fallback `ensureFreePlanRow` uses for Free).
 */
const PLAN_SEEDS: Partial<Record<PlanType, PlanSeed>> = {
  basic: BASIC_PLAN,
  pro: PRO_PLAN,
  growth: GROWTH_PLAN,
  premium: PREMIUM_PLAN,
};

async function ensurePlanRow(planType: PlanType) {
  const existing = await db.plan.findFirst({ where: { planType } });
  if (existing) return existing;

  const seed = PLAN_SEEDS[planType];
  if (!seed) return null;

  console.warn(
    `${LOG_PREFIX} Plan row missing for "${planType}" — creating it from code constants`,
  );
  try {
    return await db.plan.create({ data: toPlanSeed(seed) });
  } catch {
    // Concurrent webhook created it first.
    return db.plan.findFirst({ where: { planType } });
  }
}

async function ensurePlanForSubscription(sub: PolarSubscription) {
  const planType = getPlanTypeByProductName(sub.product?.name);
  return planType ? ensurePlanRow(planType as PlanType) : null;
}

export type PolarWebhookEventType =
  | "order.created"
  | "order.paid"
  | "subscription.created"
  | "subscription.updated"
  | "subscription.active"
  | "subscription.canceled"
  | "subscription.revoked";

type PolarSubscription = {
  id?: string;
  status?: string;
  metadata?: { userId?: string };
  user_metadata?: { userId?: string };
  customer?: { id?: string; externalId?: string };
  customerId?: string;
  customer_id?: string;
  priceId?: string;
  prices?: { id?: string; productId?: string }[];
  productId?: string;
  product_id?: string;
  product?: { id?: string; name?: string; prices?: { id?: string }[] };
  currentPeriodStart?: string;
  current_period_start?: string;
  currentPeriodEnd?: string;
  current_period_end?: string;
  recurringInterval?: string;
  recurring_interval?: string;
  cancelAtPeriodEnd?: boolean;
  cancel_at_period_end?: boolean;
  canceledAt?: string;
  canceled_at?: string;
  discount?: { duration?: string | null } | null;
};

type PolarOrder = {
  id?: string;
  status?: string;
  paid?: boolean;
  totalAmount?: number;
  total_amount?: number;
  amount?: number;
  currency?: string;
  metadata?: {
    userId?: string;
    slugy_click_id?: string;
    slugyClickId?: string;
    slugy_id?: string;
  };
  custom_data?: Record<string, unknown>;
  customData?: Record<string, unknown>;
  customerId?: string;
  customer_id?: string;
  productId?: string;
  product_id?: string;
  subscriptionId?: string | null;
  subscription_id?: string | null;
  customer?: { id?: string; externalId?: string; external_id?: string };
  product?: { name?: string };
  items?: {
    productPriceId?: string | null;
    product_price_id?: string | null;
  }[];
};

function getPriceId(sub: PolarSubscription): string | null {
  const id =
    sub.prices?.[0]?.id ?? sub.product?.prices?.[0]?.id ?? sub.priceId ?? null;
  return id ?? null;
}

function matchesPriceId(
  plan: { monthlyPriceId: string | null; yearlyPriceId: string | null },
  priceId: string,
): boolean {
  const p = priceId.trim();
  return plan.monthlyPriceId?.trim() === p || plan.yearlyPriceId?.trim() === p;
}

async function findPlanByPriceId(priceId: string) {
  let plan = await db.plan.findFirst({
    where: { OR: [{ monthlyPriceId: priceId }, { yearlyPriceId: priceId }] },
  });
  if (plan) return plan;
  const plans = await db.plan.findMany({
    where: {
      OR: [{ monthlyPriceId: { not: null } }, { yearlyPriceId: { not: null } }],
    },
  });
  return plans.find((p) => matchesPriceId(p, priceId)) ?? null;
}

/**
 * Resolve the DB plan for a Polar subscription. Prefers the price id mapping
 * (with an on-demand Polar price sync), then falls back to the product name —
 * this is what keeps webhooks working when stored price IDs are stale or the
 * checkout was created from a product id.
 */
async function resolvePlanForSubscription(
  sub: PolarSubscription,
): Promise<Awaited<ReturnType<typeof db.plan.findFirst>> | null> {
  const priceId = getPriceId(sub);
  if (priceId) {
    const byPrice = await findPlanByPriceIdWithSync(priceId);
    if (byPrice) return byPrice;
  }

  const productName = sub.product?.name;
  const planType = getPlanTypeByProductName(productName);
  if (planType) {
    const plan = await db.plan.findFirst({ where: { planType } });
    if (plan) return plan;
  }

  return null;
}

function getOrderUserId(order: PolarOrder): string | null {
  return (
    order.metadata?.userId ??
    order.customer?.externalId ??
    order.customer?.external_id ??
    null
  );
}

function getOrderCustomerId(order: PolarOrder): string | null {
  return order.customerId ?? order.customer_id ?? order.customer?.id ?? null;
}

function getOrderPriceId(order: PolarOrder): string | null {
  const item = order.items?.find(
    (item) => item.productPriceId || item.product_price_id,
  );
  return item?.productPriceId ?? item?.product_price_id ?? null;
}

async function isBasicOrder(order: PolarOrder): Promise<boolean> {
  if (getPlanTypeByProductName(order.product?.name) === "basic") return true;

  const productId = order.productId ?? order.product_id;
  const priceId = getOrderPriceId(order);
  if (!productId && !priceId) return false;

  const basicPlan = await db.plan.findFirst({
    where: { planType: "basic" },
    select: { monthlyPriceId: true, yearlyPriceId: true },
  });

  return (
    Boolean(priceId) &&
    (basicPlan?.monthlyPriceId === priceId ||
      basicPlan?.yearlyPriceId === priceId)
  );
}

async function activateBasicOrderEntitlement(order: PolarOrder) {
  const userId = getOrderUserId(order);
  const customerId = getOrderCustomerId(order);
  const paid =
    order.paid === true ||
    order.status === "paid" ||
    (order.totalAmount ?? order.total_amount) === 0;

  if (!userId || !customerId || !paid || !(await isBasicOrder(order))) {
    return false;
  }

  await activateBasicEntitlement({
    userId,
    customerId,
    priceId: getOrderPriceId(order),
  });
  await revalidateSubscriptionCache();
  return true;
}

async function syncPlanPriceIdsFromPolar(): Promise<void> {
  try {
    const response = await polarClient.products.list({ isArchived: false });
    const items = response?.result?.items ?? [];

    const updates: Record<
      "basic" | "pro" | "growth" | "premium",
      { monthlyPriceId: string | null; yearlyPriceId: string | null }
    > = {
      basic: { monthlyPriceId: null, yearlyPriceId: null },
      pro: { monthlyPriceId: null, yearlyPriceId: null },
      growth: { monthlyPriceId: null, yearlyPriceId: null },
      premium: { monthlyPriceId: null, yearlyPriceId: null },
    };

    for (const product of items) {
      const planType = getPlanTypeByProductName(product.name ?? "");
      if (!planType) continue;

      for (const price of product.prices ?? []) {
        const raw = price as {
          id?: string;
          recurring_interval?: string;
          recurringInterval?: string;
        };
        const id = raw.id ?? "";
        const interval = (raw.recurringInterval ??
          raw.recurring_interval ??
          "") as string;
        if (!id) continue;
        if (interval === "month") updates[planType].monthlyPriceId = id;
        if (interval === "year") updates[planType].yearlyPriceId = id;
        if (!interval && planType === "basic") {
          // Basic can be a one-time "forever" product (non-recurring).
          updates.basic.monthlyPriceId = id;
          updates.basic.yearlyPriceId = id;
        }
      }
    }

    for (const planType of ["basic", "pro", "growth", "premium"] as const) {
      const monthlyPriceId = updates[planType].monthlyPriceId;
      const yearlyPriceId = updates[planType].yearlyPriceId;
      if (!monthlyPriceId && !yearlyPriceId) continue;

      const plan = await db.plan.findFirst({ where: { planType } });
      if (!plan) continue;

      await db.plan.update({
        where: { id: plan.id },
        data: {
          ...(monthlyPriceId && { monthlyPriceId }),
          ...(yearlyPriceId && { yearlyPriceId }),
        },
      });
    }

    console.log(
      `${LOG_PREFIX} Synced Basic/Pro/Growth plan price IDs from Polar API`,
    );
  } catch (err) {
    console.error(`${LOG_PREFIX} Failed to sync plan price IDs:`, err);
  }
}

async function findPlanByPriceIdWithSync(priceId: string) {
  let plan = await findPlanByPriceId(priceId);
  if (plan) return plan;
  await syncPlanPriceIdsFromPolar();
  plan = await findPlanByPriceId(priceId);
  if (plan) return plan;
  const candidatePlans = await db.plan.findMany({
    where: { planType: { in: ["basic", "pro", "growth", "premium"] } },
  });
  return candidatePlans.find((p) => matchesPriceId(p, priceId)) ?? null;
}

function getUserId(sub: PolarSubscription): string | null {
  return (
    sub.metadata?.userId ??
    sub.user_metadata?.userId ??
    sub.customer?.externalId ??
    null
  );
}

function getCustomerId(sub: PolarSubscription): string | null {
  return sub.customerId ?? sub.customer_id ?? sub.customer?.id ?? null;
}

function getSubscriptionFields(sub: PolarSubscription) {
  const periodStart = sub.currentPeriodStart ?? sub.current_period_start;
  const periodEnd = sub.currentPeriodEnd ?? sub.current_period_end;
  const recurringInterval = sub.recurringInterval ?? sub.recurring_interval;
  const cancelAtPeriodEnd =
    sub.cancelAtPeriodEnd ?? sub.cancel_at_period_end ?? false;
  return {
    customerId: getCustomerId(sub),
    periodStart: periodStart ? new Date(periodStart) : undefined,
    periodEnd: periodEnd ? new Date(periodEnd) : undefined,
    billingInterval:
      recurringInterval === "year" ? ("year" as const) : ("month" as const),
    cancelAtPeriodEnd,
  };
}

function getNormalizedPeriodEnd(
  planType: PlanType,
  periodStart: Date,
  periodEnd: Date | undefined,
  _sub?: PolarSubscription,
): Date {
  // Basic is a one-time forever plan. If provider doesn't send recurring
  // bounds, keep it active for a long lifetime window.
  if (planType === "basic") {
    if (!periodEnd || periodEnd <= periodStart) {
      const lifetimeEnd = new Date(periodStart);
      lifetimeEnd.setFullYear(lifetimeEnd.getFullYear() + 100);
      return lifetimeEnd;
    }
    return periodEnd;
  }

  if (periodEnd) return periodEnd;
  const fallbackEnd = new Date(periodStart);
  fallbackEnd.setMonth(fallbackEnd.getMonth() + 1);
  return fallbackEnd;
}

async function findExistingSubscription(sub: PolarSubscription) {
  const subscriptionId = sub.id;
  if (!subscriptionId) return null;
  let existing = await db.subscription.findFirst({
    where: { subscriptionId },
    include: { plan: { select: { planType: true } } },
  });
  if (existing) return existing;
  const customerId = getCustomerId(sub);
  if (!customerId) return null;
  existing = await db.subscription.findFirst({
    where: { customerId },
    include: { plan: { select: { planType: true } } },
  });
  if (existing) {
    await db.subscription.update({
      where: { id: existing.id },
      data: { subscriptionId },
    });
  }
  return existing;
}

async function deactivateSubscription(
  subscriptionId: string,
  options?: { canceledAt?: Date },
) {
  await downgradeToBasicLimits({
    subscriptionId,
    canceledAt: options?.canceledAt,
  });
  await revalidateSubscriptionCache();
  return true;
}

function normalizeIncomingStatus(status: string): string {
  return status.toLowerCase().trim();
}

/**
 * Maps Polar statuses for our access model:
 * - canceled + still in paid period → keep active with cancelAtPeriodEnd
 * - past_due/unpaid within period → grace (active)
 * - past_due/unpaid/canceled after period → inactive (caller deactivates)
 */
function resolveUpdatedAccess(input: {
  remoteStatus: string;
  cancelAtPeriodEnd: boolean;
  periodEnd: Date | undefined;
  hasLifetimeAccess?: boolean;
  now?: Date;
}): {
  action: "deactivate" | "cancel_at_period_end" | "update";
  status: string;
  cancelAtPeriodEnd: boolean;
} {
  const now = input.now ?? new Date();
  const status = normalizeIncomingStatus(input.remoteStatus);
  const periodEnded = Boolean(input.periodEnd && input.periodEnd <= now);
  const cancelAtPeriodEnd =
    input.cancelAtPeriodEnd || status === "canceled" || status === "cancelled";

  if (status === "revoked") {
    return {
      action: "deactivate",
      status: "inactive",
      cancelAtPeriodEnd: false,
    };
  }

  if (
    (status === "past_due" || status === "unpaid" || cancelAtPeriodEnd) &&
    periodEnded &&
    !input.hasLifetimeAccess
  ) {
    return {
      action: "deactivate",
      status: "inactive",
      cancelAtPeriodEnd: false,
    };
  }

  if (cancelAtPeriodEnd) {
    return {
      action: "cancel_at_period_end",
      status: "active",
      cancelAtPeriodEnd: true,
    };
  }

  if (status === "past_due" || status === "unpaid") {
    // Grace while still inside the paid period.
    return { action: "update", status: "active", cancelAtPeriodEnd: false };
  }

  return {
    action: "update",
    status: status || "active",
    cancelAtPeriodEnd: false,
  };
}

/**
 * Merchant sale attribution: when a Polar checkout carries `slugy_click_id`
 * in metadata/customData, record a `sale` LeadEvent against the clicking link.
 * Amounts from Polar are minor units (cents) — converted to major units.
 * Never throws; billing must not stall on attribution failures.
 */
async function attributePolarOrderToSlugyClick(
  order: PolarOrder,
  sourceId: string,
): Promise<void> {
  const meta = {
    ...(order.customData ?? {}),
    ...(order.custom_data ?? {}),
    ...(order.metadata ?? {}),
  } as Record<string, unknown>;
  const raw =
    order.metadata?.slugy_click_id ??
    order.metadata?.slugyClickId ??
    order.metadata?.slugy_id ??
    meta["slugy_click_id"] ??
    meta["slugyClickId"] ??
    meta["slugy_id"];
  const clickId = typeof raw === "string" ? raw.trim() : "";
  if (!clickId) return;

  const cents = order.totalAmount ?? order.total_amount ?? order.amount ?? 0;
  const saleAmount = typeof cents === "number" && cents > 0 ? cents / 100 : 0;
  if (!saleAmount) return;

  const currency =
    typeof order.currency === "string"
      ? order.currency
      : typeof meta["currency"] === "string"
        ? (meta["currency"] as string)
        : "USD";
  const customerExternalId =
    getOrderUserId(order) ??
    getOrderCustomerId(order) ??
    (typeof meta["customerExternalId"] === "string"
      ? (meta["customerExternalId"] as string)
      : null);
  if (!customerExternalId) return;

  const { recordIntegrationSale } = await import("@/lib/leads/record-sale");
  const result = await recordIntegrationSale({
    clickId,
    customerExternalId,
    saleAmount,
    saleCurrency: currency,
    source: "polar",
    sourceId: order.id ?? sourceId,
  });
  if (!result.ok) {
    console.warn(`${LOG_PREFIX} attribution skipped:`, result.message);
  }
}

async function handleOrderCreated(order: PolarOrder) {
  console.log(`${LOG_PREFIX} order.created`, order?.id ?? "no-id");
  await attributePolarOrderToSlugyClick(order, "order.created").catch((e) =>
    console.error(`${LOG_PREFIX} attribution failed`, e),
  );
  if (await activateBasicOrderEntitlement(order)) return;

  const userId = getOrderUserId(order);
  if (!userId) {
    console.error(`${LOG_PREFIX} No user ID in order metadata`);
    return;
  }
  const customerId = getOrderCustomerId(order);
  if (customerId) {
    await db.user.update({
      where: { id: userId },
      data: { customerId },
    });
  }
}

async function handleOrderPaid(order: PolarOrder) {
  console.log(`${LOG_PREFIX} order.paid`, order?.id ?? "no-id");
  await attributePolarOrderToSlugyClick(order, "order.paid").catch((e) =>
    console.error(`${LOG_PREFIX} attribution failed`, e),
  );
  if (await activateBasicOrderEntitlement(order)) return;

  const subscriptionId = order.subscriptionId ?? order.subscription_id ?? null;
  if (!subscriptionId) return;

  let existing = await db.subscription.findFirst({
    where: { subscriptionId },
    select: subscriptionWithPlanSelect,
  });

  if (!existing) {
    const userId = getOrderUserId(order);
    if (userId) {
      existing = await db.subscription.findFirst({
        where: { referenceId: userId },
        select: subscriptionWithPlanSelect,
      });
    }
  }

  if (!existing) return;

  // Point the local row at the freshly paid subscription before syncing so we
  // never re-read a stale (possibly canceled) subscription id.
  if (existing.subscriptionId !== subscriptionId) {
    await db.subscription.update({
      where: { id: existing.id },
      data: { subscriptionId },
    });
    existing = { ...existing, subscriptionId };
  }

  await syncSubscriptionFromPolar(existing);
  await revalidateSubscriptionCache();
}

async function handleSubscriptionCreated(sub: PolarSubscription) {
  console.log(`${LOG_PREFIX} subscription.created`, sub?.id ?? "no-id");
  const userId = getUserId(sub);
  if (!userId) {
    console.error(`${LOG_PREFIX} No user ID in subscription metadata`);
    return;
  }
  let plan = await resolvePlanForSubscription(sub);
  if (!plan) plan = await ensurePlanForSubscription(sub);
  if (!plan) {
    console.error(
      `${LOG_PREFIX} Plan not found for subscription:`,
      sub.id,
      "Price:",
      getPriceId(sub),
      "Product:",
      sub.product?.name,
    );
    return;
  }
  const priceId = getPriceId(sub) ?? plan.monthlyPriceId ?? "";
  const fields = getSubscriptionFields(sub);
  const periodStart = fields.periodStart ?? new Date();
  const periodEnd = getNormalizedPeriodEnd(
    plan.planType as PlanType,
    periodStart,
    fields.periodEnd,
    sub,
  );

  const existing = await db.subscription.findUnique({
    where: { referenceId: userId },
    select: {
      status: true,
      periodStart: true,
      periodEnd: true,
      plan: { select: { planType: true } },
    },
  });

  const existingStatus = existing?.status?.toLowerCase() ?? "";
  const hasActivePaidPlan =
    existing &&
    ["pro", "growth", "premium"].includes(existing.plan.planType) &&
    ["active", "trialing"].includes(existingStatus) &&
    (existing.periodEnd > new Date() ||
      isLifetimeBillingPeriod(
        existing.plan.planType,
        existing.periodStart,
        existing.periodEnd,
      ));

  if (hasActivePaidPlan && plan.planType === "basic") {
    console.warn(
      `${LOG_PREFIX} Refusing to overwrite active paid subscription with Basic for user ${userId}`,
    );
    return;
  }

  await db.subscription.upsert({
    where: { referenceId: userId },
    create: {
      referenceId: userId,
      planId: plan.id,
      priceId,
      subscriptionId: sub.id,
      customerId: fields.customerId ?? undefined,
      status: sub.status ?? "active",
      provider: "polar",
      periodStart,
      periodEnd,
      billingInterval: fields.billingInterval,
      cancelAtPeriodEnd: fields.cancelAtPeriodEnd,
    },
    update: {
      planId: plan.id,
      priceId,
      subscriptionId: sub.id,
      customerId: fields.customerId ?? undefined,
      status: sub.status ?? "active",
      provider: "polar",
      periodStart,
      periodEnd,
      billingInterval: fields.billingInterval,
      cancelAtPeriodEnd: fields.cancelAtPeriodEnd,
    },
  });
  if (fields.customerId) {
    await db.user.update({
      where: { id: userId },
      data: { customerId: fields.customerId },
    });
  }
  await syncUserLimits(userId, plan.planType);
  await revalidateSubscriptionCache();
}

async function handleSubscriptionUpdated(sub: PolarSubscription) {
  console.log(
    `${LOG_PREFIX} subscription.updated`,
    sub?.id ?? "no-id",
    sub?.status,
  );
  const existing = await findExistingSubscription(sub);
  if (!existing) {
    console.error(`${LOG_PREFIX} Subscription not found:`, sub.id);
    return;
  }
  const fields = getSubscriptionFields(sub);
  const remoteStatus = sub.status ?? existing.status;
  const periodEnd = fields.periodEnd ?? existing.periodEnd;
  const hasLifetimeAccess = isLifetimeBillingPeriod(
    existing.plan.planType,
    existing.periodStart,
    existing.periodEnd,
  );
  const access = resolveUpdatedAccess({
    remoteStatus,
    cancelAtPeriodEnd: fields.cancelAtPeriodEnd,
    periodEnd,
    hasLifetimeAccess,
  });

  if (access.action === "deactivate") {
    const canceledAt = sub.canceledAt ?? sub.canceled_at;
    await deactivateSubscription(existing.id, {
      canceledAt: canceledAt ? new Date(canceledAt) : new Date(),
    });
    return;
  }

  const priceId = getPriceId(sub);
  const resolvedSubscriptionPlan = await resolvePlanForSubscription(sub);
  const existingPlanType = existing.plan.planType?.toLowerCase();
  const resolvedPlanType = resolvedSubscriptionPlan?.planType?.toLowerCase();
  const planChanged =
    Boolean(resolvedSubscriptionPlan) && resolvedPlanType !== existingPlanType;
  const updatedPlan = planChanged ? resolvedSubscriptionPlan : null;

  const updateData: Record<string, unknown> = {
    status: access.status,
    cancelAtPeriodEnd: access.cancelAtPeriodEnd,
    ...(updatedPlan && { planId: updatedPlan.id }),
    ...(updatedPlan && priceId ? { priceId } : {}),
  };
  const resolvedPlan =
    updatedPlan ??
    (await db.plan.findUnique({
      where: { id: existing.planId },
      select: { planType: true },
    }));
  const periodStart = fields.periodStart ?? existing.periodStart;
  if (fields.periodStart) updateData.periodStart = fields.periodStart;
  if (fields.periodEnd || fields.periodStart) {
    updateData.periodEnd = getNormalizedPeriodEnd(
      (resolvedPlan?.planType as PlanType) ?? "pro",
      periodStart,
      fields.periodEnd ?? existing.periodEnd,
      sub,
    );
  }
  if (access.action === "cancel_at_period_end") {
    const canceledAt = sub.canceledAt ?? sub.canceled_at;
    updateData.canceledAt = canceledAt ? new Date(canceledAt) : new Date();
  }

  await db.subscription.update({
    where: { id: existing.id },
    data: updateData,
  });
  if (updatedPlan) {
    await syncUserLimits(existing.referenceId, updatedPlan.planType);
  }
  await revalidateSubscriptionCache();
}

async function handleSubscriptionActive(sub: PolarSubscription) {
  console.log(`${LOG_PREFIX} subscription.active`, sub?.id ?? "no-id");
  let existing = await findExistingSubscription(sub);
  if (!existing) {
    const userId = getUserId(sub);
    if (!userId) {
      console.error(`${LOG_PREFIX} Cannot create subscription - no user ID`);
      return;
    }
    let plan = await resolvePlanForSubscription(sub);
    if (!plan) plan = await ensurePlanForSubscription(sub);
    if (!plan) {
      console.error(
        `${LOG_PREFIX} Cannot create subscription - plan not found for price:`,
        getPriceId(sub),
        "product:",
        sub.product?.name,
      );
      return;
    }
    const fields = getSubscriptionFields(sub);
    const periodStart = fields.periodStart ?? new Date();
    const periodEnd = getNormalizedPeriodEnd(
      plan.planType as PlanType,
      periodStart,
      fields.periodEnd,
      sub,
    );
    existing = await db.subscription.create({
      data: {
        referenceId: userId,
        planId: plan.id,
        priceId: getPriceId(sub) ?? plan.monthlyPriceId ?? undefined,
        subscriptionId: sub.id,
        customerId: fields.customerId ?? undefined,
        status: "active",
        provider: "polar",
        periodStart,
        periodEnd,
        billingInterval: fields.billingInterval,
        cancelAtPeriodEnd: false,
      },
      include: { plan: { select: { planType: true } } },
    });
    await syncUserLimits(userId, plan.planType);
  } else {
    const fields = getSubscriptionFields(sub);
    const updateData: Record<string, unknown> = {
      status: "active",
      cancelAtPeriodEnd: false,
    };
    if (fields.periodStart) updateData.periodStart = fields.periodStart;
    if (fields.periodEnd) updateData.periodEnd = fields.periodEnd;
    const priceId = getPriceId(sub);
    const plan = await resolvePlanForSubscription(sub);
    if (plan) {
      updateData.planId = plan.id;
      if (priceId) updateData.priceId = priceId;
    }
    await db.subscription.update({
      where: { id: existing.id },
      data: updateData,
    });
    if (plan) {
      await syncUserLimits(existing.referenceId, plan.planType);
    }
  }
  await revalidateSubscriptionCache();
}

async function handleSubscriptionCanceled(sub: PolarSubscription) {
  console.log(`${LOG_PREFIX} subscription.canceled`, sub?.id ?? "no-id");
  const existing = await findExistingSubscription(sub);
  if (!existing) {
    console.error(`${LOG_PREFIX} Subscription not found:`, sub.id);
    return;
  }
  const canceledAt = sub.canceledAt ?? sub.canceled_at;
  await db.subscription.update({
    where: { id: existing.id },
    data: {
      status: "active",
      canceledAt: canceledAt ? new Date(canceledAt) : new Date(),
      cancelAtPeriodEnd: true,
    },
  });
  await revalidateSubscriptionCache();
}

async function handleSubscriptionRevoked(sub: PolarSubscription) {
  console.log(`${LOG_PREFIX} subscription.revoked`, sub?.id ?? "no-id");
  const existing = await findExistingSubscription(sub);
  if (!existing) {
    console.error(`${LOG_PREFIX} Subscription not found:`, sub.id);
    return;
  }
  await deactivateSubscription(existing.id, { canceledAt: new Date() });
}

/**
 * Applies Polar webhook side effects. Throws on unexpected failures so
 * Inngest can retry. Missing metadata / unknown plans return without throw
 * (same as before — retrying would not help).
 */
export async function processPolarWebhookEvent(
  type: PolarWebhookEventType,
  payload: unknown,
): Promise<{ type: PolarWebhookEventType; ok: true }> {
  switch (type) {
    case "order.created":
      await handleOrderCreated(payload as PolarOrder);
      break;
    case "order.paid":
      await handleOrderPaid(payload as PolarOrder);
      break;
    case "subscription.created":
      await handleSubscriptionCreated(payload as PolarSubscription);
      break;
    case "subscription.updated":
      await handleSubscriptionUpdated(payload as PolarSubscription);
      break;
    case "subscription.active":
      await handleSubscriptionActive(payload as PolarSubscription);
      break;
    case "subscription.canceled":
      await handleSubscriptionCanceled(payload as PolarSubscription);
      break;
    case "subscription.revoked":
      await handleSubscriptionRevoked(payload as PolarSubscription);
      break;
    default: {
      const exhaustive: never = type;
      throw new Error(`Unhandled Polar webhook type: ${exhaustive}`);
    }
  }

  return { type, ok: true };
}
