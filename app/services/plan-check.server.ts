import { authenticate } from "../shopify.server";
import { PLAN } from "../config.server";
import { createTtlCache } from "../lib/ttl-cache";
import { planCheckOptions } from "../lib/billing-gate";
import { setBillingStatus } from "./sales.server";
import { noteTrialStart } from "./trial.server";

type AdminBilling = Awaited<ReturnType<typeof authenticate.admin>>["billing"];
type PlanCheck = Awaited<ReturnType<AdminBilling["check"]>>;

/**
 * Every admin page load runs the layout loader and the page loader together, and each asked Shopify for the
 * subscription. One check is shared for a few seconds instead. The cache is per process, so it is only for
 * reads that tolerate a few seconds of delay: writes and the return from a plan approval pass `fresh`.
 * Every check includes test charges (see `planCheckOptions`), so there is one check per shop.
 */
const cache = createTtlCache<PlanCheck>(10_000);
const generations = new Map<string, number>();

const generationOf = (shop: string) => generations.get(shop) ?? 0;

export function invalidatePlanCheck(shop: string): void {
  generations.set(shop, generationOf(shop) + 1);
  cache.invalidate(shop);
}

/** The shop's active SaleAhead subscriptions, test charges included. For actions that cancel them. */
export async function findPlanSubscriptions(billing: AdminBilling): Promise<PlanCheck> {
  return billing.check(planCheckOptions(PLAN));
}

export async function checkPlan(billing: AdminBilling, shop: string, options: { fresh?: boolean } = {}): Promise<PlanCheck> {
  if (options.fresh) invalidatePlanCheck(shop);
  return cache.get(shop, async () => {
    const generation = generationOf(shop);
    const check = await findPlanSubscriptions(billing);
    // A webhook or action that changed the plan while this was in flight wins; don't overwrite it with older news.
    if (generation === generationOf(shop)) {
      await setBillingStatus(shop, check.hasActivePayment, check.appSubscriptions[0]?.name ?? null);
    }
    if (check.hasActivePayment) await noteTrialStart(shop);
    return check;
  });
}
