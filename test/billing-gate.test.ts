import { test } from "node:test";
import assert from "node:assert/strict";
import { planCheckOptions, returnedFromPlanApproval, shouldRedirectToPlan } from "../app/lib/billing-gate.ts";

test("a new install without a plan is sent to the Plan page", () => {
  assert.equal(shouldRedirectToPlan({ hasActivePayment: false, paused: false, changedPrices: 0 }), true);
});

test("a subscribed shop is never redirected", () => {
  assert.equal(shouldRedirectToPlan({ hasActivePayment: true, paused: false, changedPrices: 0 }), false);
});

test("prices still changed by a sale keep the list reachable without a plan", () => {
  assert.equal(shouldRedirectToPlan({ hasActivePayment: false, paused: false, changedPrices: 3 }), false);
});

// Regression (QA PT-08): Pause cancels the plan, but the history must stay readable.
test("a paused shop can still read its sales list", () => {
  assert.equal(shouldRedirectToPlan({ hasActivePayment: false, paused: true, changedPrices: 0 }), false);
});

// Regression (App Store 1.2.2 pause, Dec 2026): after approving the plan, the reviewer was sent back to the
// Plan page on every tab. On a store with no payment method Shopify creates a test charge even when the app
// asks for a live one, and a live-only check (`isTest: false`) can't see test charges.
test("plan checks include test charges, so a charge Shopify made a test still counts", () => {
  const options = planCheckOptions("Pro");
  assert.deepEqual(options, { plans: ["Pro"], isTest: true });

  // The billing library's filter for active subscriptions: plan name, and `isTest || !subscription.test`.
  const approved = [{ name: "Pro", test: true }];
  const seen = approved.filter((s) => options.plans.includes(s.name) && (options.isTest || !s.test));
  assert.equal(seen.length, 1);
  assert.equal(shouldRedirectToPlan({ hasActivePayment: seen.length > 0, paused: false, changedPrices: 0 }), false);
});

test("returning from Shopify's approval page is recognised by its charge_id", () => {
  assert.equal(returnedFromPlanApproval("https://app.example.com/app?charge_id=123&shop=a.myshopify.com"), true);
  assert.equal(returnedFromPlanApproval("https://app.example.com/app?shop=a.myshopify.com"), false);
  assert.equal(returnedFromPlanApproval("not a url"), false);
});
