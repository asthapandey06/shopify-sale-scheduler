import { shouldRedirectToPlan } from "./billing-gate.ts";

/**
 * Loads what the Sales list needs with as few waits as possible.
 *
 * The page used to wait for the plan check, then whether the shop is paused, then a count of changed prices,
 * then the list and the summary, then the trial days: six trips to the database or Shopify in a row. Every
 * read here only depends on the shop, so they all start at once and the page waits for the slowest one. The
 * count of changed prices is the summary's `variantsOnSale` (the same query), so it isn't run twice.
 */

export interface SalesPageSources<Plan extends { hasActivePayment: boolean }, Sale, Summary extends { variantsOnSale: number }> {
  checkPlan(): Promise<Plan>;
  isPaused(): Promise<boolean>;
  listSales(): Promise<Sale[]>;
  getSummary(): Promise<Summary>;
  /** Only asked when the shop has no active plan. */
  trialDays(): Promise<number>;
}

export interface SalesPageData<Plan, Sale, Summary> {
  plan: Plan;
  paused: boolean;
  sales: Sale[];
  summary: Summary;
  trialDays: number;
  redirectToPlan: boolean;
  /** Milliseconds each read took, for the page's timing log line. */
  timings: Record<string, number>;
}

export async function loadSalesPageData<Plan extends { hasActivePayment: boolean }, Sale, Summary extends { variantsOnSale: number }>(
  sources: SalesPageSources<Plan, Sale, Summary>,
  now: () => number = () => performance.now(),
): Promise<SalesPageData<Plan, Sale, Summary>> {
  const timings: Record<string, number> = {};
  const started = now();
  const timed = <T>(name: string, run: () => Promise<T>): Promise<T> =>
    run().finally(() => {
      timings[name] = Math.round(now() - started);
    });

  const planP = timed("plan", () => sources.checkPlan());
  const trialP = planP.then((plan) => (plan.hasActivePayment ? 0 : timed("trial", () => sources.trialDays())));
  // allSettled, not all: every promise gets a handler at once (no unhandled rejection while another is awaited),
  // and the plan check's error wins, because it can be a Response (reauthorization) that must reach the router.
  const [plan, paused, sales, summary, trialDays] = await Promise.allSettled([
    planP,
    timed("paused", () => sources.isPaused()),
    timed("list", () => sources.listSales()),
    timed("summary", () => sources.getSummary()),
    trialP,
  ]);
  for (const result of [plan, paused, sales, summary, trialDays]) {
    if (result.status === "rejected") throw result.reason;
  }
  const value = <T>(result: PromiseSettledResult<T>) => (result as PromiseFulfilledResult<T>).value;

  const data = {
    plan: value(plan),
    paused: value(paused),
    sales: value(sales),
    summary: value(summary),
    trialDays: value(trialDays),
  };
  return {
    ...data,
    redirectToPlan: shouldRedirectToPlan({
      hasActivePayment: data.plan.hasActivePayment,
      paused: data.paused,
      changedPrices: data.summary.variantsOnSale,
    }),
    timings,
  };
}
