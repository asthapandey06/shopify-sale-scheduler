/**
 * Whether the Sales list sends the merchant to the Plan page.
 * - An active plan: no.
 * - Prices still changed by a sale: no, the merchant must be able to reach it to restore them.
 * - Paused: no. Pause cancels the plan but keeps the history, which must stay readable; the page shows a
 *   Resume banner that leads back to the Plan page.
 * - Otherwise (new install, declined or lapsed plan): yes (App Store requirement 1.2.2).
 */
export function shouldRedirectToPlan(state: { hasActivePayment: boolean; paused: boolean; changedPrices: number }): boolean {
  if (state.hasActivePayment) return false;
  if (state.paused) return false;
  return state.changedPrices === 0;
}

/**
 * What every plan check asks Shopify for. It always includes test charges (`isTest: true`).
 *
 * Whether we *request* a test or a live charge is decided per store (`isTestBillingShop`), but Shopify has the
 * last word: on a store with no payment method, such as the stores App Store reviewers use, it creates a test
 * charge even when we asked for a live one. The billing library's check drops test subscriptions unless
 * `isTest` is true, so a live-only check never saw the plan the reviewer had just approved, and every page sent
 * them back to the Plan page (App Store 1.2.2 rejection, December 2026). Shopify only marks a charge as a test
 * when the app asked for one or the store can't be billed, so counting it as a plan is safe.
 */
export function planCheckOptions(plan: string): { plans: string[]; isTest: true } {
  return { plans: [plan], isTest: true };
}

/**
 * After the merchant approves a charge, Shopify sends them back to the app with `charge_id` in the URL. That
 * page load must ask Shopify again instead of reusing a plan check cached a few seconds before the approval.
 */
export function returnedFromPlanApproval(url: string): boolean {
  try {
    return new URL(url).searchParams.has("charge_id");
  } catch {
    return false;
  }
}
