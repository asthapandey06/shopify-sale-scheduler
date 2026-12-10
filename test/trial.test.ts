import { test } from "node:test";
import assert from "node:assert/strict";
import { remainingTrialDays, shopFingerprint } from "../app/lib/trial.ts";

const DAY = 24 * 60 * 60 * 1000;
const now = new Date("2026-12-10T12:00:00Z");

// Regression (QA N4): reinstalling the app gave a fresh 7-day trial every time.
test("a shop that never had a trial gets the full trial", () => {
  assert.equal(remainingTrialDays(7, null, now), 7);
});

test("a returning shop gets only the days it has left", () => {
  assert.equal(remainingTrialDays(7, new Date(now.getTime() - 2 * DAY - 1000), now), 5);
  assert.equal(remainingTrialDays(7, new Date(now.getTime() - 6 * DAY), now), 1);
});

test("a partly used day still counts as remaining", () => {
  assert.equal(remainingTrialDays(7, new Date(now.getTime() - 3 * 60 * 60 * 1000), now), 7);
});

test("a used-up trial gives zero, never a negative number", () => {
  assert.equal(remainingTrialDays(7, new Date(now.getTime() - 7 * DAY), now), 0);
  assert.equal(remainingTrialDays(7, new Date(now.getTime() - 400 * DAY), now), 0);
});

test("a start time in the future (clock skew) never gives more than the configured trial", () => {
  assert.equal(remainingTrialDays(7, new Date(now.getTime() + 5 * DAY), now), 7);
  assert.equal(remainingTrialDays(0, null, now), 0);
});

test("the shop fingerprint is stable, keyed, and hides the domain", () => {
  const a = shopFingerprint("Demo-Shop.myshopify.com ", "key-1");
  assert.equal(a, shopFingerprint("demo-shop.myshopify.com", "key-1"));
  assert.notEqual(a, shopFingerprint("demo-shop.myshopify.com", "key-2"));
  assert.notEqual(a, shopFingerprint("other.myshopify.com", "key-1"));
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.ok(!a.includes("demo"));
  assert.throws(() => shopFingerprint("demo-shop.myshopify.com", ""));
});
