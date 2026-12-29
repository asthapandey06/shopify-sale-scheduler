import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSalesPageData } from "../app/lib/sales-page-data.ts";

type Plan = { hasActivePayment: boolean };
type Summary = { variantsOnSale: number };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function sources(overrides: Partial<{ plan: Plan; paused: boolean; summary: Summary }> = {}) {
  const asked: string[] = [];
  return {
    asked,
    sources: {
      checkPlan: async () => (asked.push("plan"), overrides.plan ?? { hasActivePayment: true }),
      isPaused: async () => (asked.push("paused"), overrides.paused ?? false),
      listSales: async () => (asked.push("list"), ["sale"]),
      getSummary: async () => (asked.push("summary"), overrides.summary ?? { variantsOnSale: 0 }),
      trialDays: async () => (asked.push("trial"), 14),
    },
  };
}

test("every read starts before any of them has finished (the page waits for the slowest, not their sum)", async () => {
  const started: string[] = [];
  const plan = deferred<Plan>();
  const paused = deferred<boolean>();
  const list = deferred<string[]>();
  const summary = deferred<Summary>();
  const loading = loadSalesPageData({
    checkPlan: () => (started.push("plan"), plan.promise),
    isPaused: () => (started.push("paused"), paused.promise),
    listSales: () => (started.push("list"), list.promise),
    getSummary: () => (started.push("summary"), summary.promise),
    trialDays: async () => 0,
  });
  assert.deepEqual(started.sort(), ["list", "paused", "plan", "summary"]);
  plan.resolve({ hasActivePayment: true });
  paused.resolve(false);
  list.resolve(["a", "b"]);
  summary.resolve({ variantsOnSale: 3 });
  const data = await loading;
  assert.deepEqual(data.sales, ["a", "b"]);
  assert.equal(data.redirectToPlan, false);
  assert.deepEqual(Object.keys(data.timings).sort(), ["list", "paused", "plan", "summary"]);
});

test("a shop with a plan isn't asked for trial days and isn't sent to the plan page", async () => {
  const { asked, sources: s } = sources({ plan: { hasActivePayment: true } });
  const data = await loadSalesPageData(s);
  assert.equal(data.trialDays, 0);
  assert.equal(data.redirectToPlan, false);
  assert.ok(!asked.includes("trial"));
});

test("no plan and no changed prices goes to the plan page; the summary's count of changed prices is used", async () => {
  const none = await loadSalesPageData(sources({ plan: { hasActivePayment: false }, summary: { variantsOnSale: 0 } }).sources);
  assert.equal(none.redirectToPlan, true);
  assert.equal(none.trialDays, 14);

  // Prices still changed: the merchant must reach the list to restore them.
  const changed = await loadSalesPageData(sources({ plan: { hasActivePayment: false }, summary: { variantsOnSale: 2 } }).sources);
  assert.equal(changed.redirectToPlan, false);

  // Paused: history stays readable.
  const paused = await loadSalesPageData(sources({ plan: { hasActivePayment: false }, paused: true }).sources);
  assert.equal(paused.redirectToPlan, false);
});

test("the plan check's error wins, so a reauthorization Response reaches the router", async () => {
  const reauth = new Response(null, { status: 401 });
  await assert.rejects(
    loadSalesPageData({
      checkPlan: () => new Promise<Plan>((_, reject) => setTimeout(() => reject(reauth), 5)),
      isPaused: async () => {
        throw new Error("database down");
      },
      listSales: async () => [],
      getSummary: async () => ({ variantsOnSale: 0 }),
      trialDays: async () => 0,
    }),
    (error) => error === reauth,
  );
});

test("a failing read fails the page instead of showing empty data", async () => {
  await assert.rejects(
    loadSalesPageData({
      checkPlan: async () => ({ hasActivePayment: true }),
      isPaused: async () => false,
      listSales: async () => [],
      getSummary: async () => {
        throw new Error("summary query failed");
      },
      trialDays: async () => 0,
    }),
    /summary query failed/,
  );
});
