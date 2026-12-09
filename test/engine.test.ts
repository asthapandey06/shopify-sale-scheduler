import { test } from "node:test";
import assert from "node:assert/strict";
import { createSaleEngine, type EngineDeps } from "../app/lib/sale-engine.ts";
import { createMemoryRepo } from "../app/lib/memory-repo.ts";
import { BUSY_SKIP_MESSAGE, type SaleRecord } from "../app/lib/sale-types.ts";
import { clock, createFakeStore, silentLogger } from "./helpers.ts";

const SHOP = "demo.myshopify.com";

function setup(overrides: Partial<EngineDeps> = {}) {
  const mem = createMemoryRepo();
  const store = createFakeStore();
  const time = clock("2026-11-01T10:00:00Z");
  mem.setBilling(SHOP, true);
  store.addProduct("gid://shopify/Product/1", [
    { id: "gid://shopify/ProductVariant/11", price: "100.00" },
    { id: "gid://shopify/ProductVariant/12", price: "50.00", compareAtPrice: "70.00" },
  ]);
  store.addProduct("gid://shopify/Product/2", [{ id: "gid://shopify/ProductVariant/21", price: "0.00" }]);
  store.collections.set("gid://shopify/Collection/9", ["gid://shopify/Product/1", "gid://shopify/Product/2"]);

  const engine = createSaleEngine({
    repo: mem.repo,
    gateway: async () => store.gateway,
    now: time.now,
    logger: silentLogger,
    owner: "worker-a",
    maxVariantsPerSale: 100,
    ...overrides,
  });

  const addSale = (partial: Partial<SaleRecord> = {}) =>
    mem.addSale({
      id: partial.id ?? "sale_1",
      shop: SHOP,
      name: "Black Friday",
      status: "SCHEDULED",
      blockCodes: false,
      discountType: "PERCENTAGE",
      discountValue: "20",
      rounding: "NONE",
      targetType: "PRODUCTS",
      targets: [{ id: "gid://shopify/Product/1", title: "Shirt" }],
      startsAt: new Date("2026-11-01T10:00:00Z"),
      endsAt: new Date("2026-11-01T12:00:00Z"),
      ...partial,
    });

  const price = (id: string) => store.variants.get(`gid://shopify/ProductVariant/${id}`)!;
  return { mem, store, time, engine, addSale, price };
}

test("applies a sale at start and restores exact originals at end", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();

  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["80.00", "100.00"]);
  // Already marked down: keeps its higher compare-at price.
  assert.deepEqual([price("12").price, price("12").compareAtPrice], ["40.00", "70.00"]);

  await engine.tick(); // not due yet
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");

  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["100.00", null]);
  assert.deepEqual([price("12").price, price("12").compareAtPrice], ["50.00", "70.00"]);
  assert.equal(mem.shopLock(SHOP).owner, null, "lease released");
});

test("collections expand to variants and unsalable variants are skipped", async () => {
  const { mem, engine, addSale, price } = setup();
  addSale({ targetType: "COLLECTIONS", targets: [{ id: "gid://shopify/Collection/9", title: "All" }] });
  await engine.tick();
  assert.equal(price("21").price, "0.00");
  const skipped = [...mem.items.values()].filter((i) => i.status === "SKIPPED");
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].message, "Variant price is zero");
});

test("a price edited by the merchant during the sale is left alone", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "75.00"; // merchant edit
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(price("11").price, "75.00");
  assert.equal(price("12").price, "50.00");
  const conflict = [...mem.items.values()].find((i) => i.variantId.endsWith("/11"))!;
  assert.equal(conflict.status, "CONFLICT");
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
});

// Regression (QA PT-03): the "was" price the app added must not outlive the sale on an edited variant.
test("a merchant-edited price keeps its value but loses the compare-at price the sale added", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["80.00", "100.00"]);
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "75.00"; // merchant edit
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["75.00", null]);
  const item = [...mem.items.values()].find((i) => i.variantId.endsWith("/11"))!;
  assert.equal(item.status, "CONFLICT");
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
});

test("a compare-at price the merchant changed during the sale is left alone", async () => {
  const { store, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  const live = store.variants.get("gid://shopify/ProductVariant/11")!;
  live.price = "75.00";
  live.compareAtPrice = "130.00"; // merchant set their own "was" price
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["75.00", "130.00"]);
});

test("a failed compare-at cleanup is retried instead of being forgotten", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "75.00";
  time.set("2026-11-01T12:00:00Z");
  store.failUpdates(1);
  await engine.tick();
  assert.notEqual(mem.sales.get("sale_1")!.status, "COMPLETED");
  time.set("2026-11-01T13:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.deepEqual([price("11").price, price("11").compareAtPrice], ["75.00", null]);
});

test("transient Shopify errors retry with backoff, then succeed", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  store.failUpdates(1);
  await engine.tick();
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.status, "ACTIVATING");
  assert.equal(sale.attempts, 1);
  assert.ok(sale.nextAttemptAt && sale.nextAttemptAt > time.now());

  await engine.tick(); // still backing off
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVATING");

  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.equal(price("11").price, "80.00");
  // The snapshot was taken once; originals are not overwritten by the retry.
  assert.equal(mem.items.size, 2);
  assert.equal([...mem.items.values()].find((i) => i.variantId.endsWith("/11"))!.originalPrice, "100.00");
});

test("activation that keeps failing after partial changes rolls back", async () => {
  const { mem, store, time, engine, addSale, price } = setup({ maxActivationAttempts: 2, batchSize: 1 });
  addSale();
  // First variant succeeds, then every call fails.
  const realUpdate = store.gateway.updateVariantPrices;
  let n = 0;
  store.gateway.updateVariantPrices = async (productId, updates) => {
    n += 1;
    if (n > 1) throw new Error("boom");
    return realUpdate(productId, updates);
  };
  await engine.tick();
  assert.equal(price("11").price, "80.00");
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "REVERTING");

  store.gateway.updateVariantPrices = realUpdate;
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
});

test("activation that fails for good after a lost write response rolls back instead of failing with prices live", async () => {
  const { mem, store, time, engine, addSale, price } = setup({ maxActivationAttempts: 1 });
  addSale();
  // Shopify applies the write, but the response is lost and bookkeeping never runs: items stay PENDING.
  store.loseResponses(1);
  await engine.tick();
  assert.equal(price("11").price, "80.00");
  assert.equal(mem.sales.get("sale_1")!.status, "REVERTING", "not FAILED, which nothing would ever revert");
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
});

test("variants rejected by Shopify are reported but do not block the sale", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  store.failVariants.add("gid://shopify/ProductVariant/12");
  addSale();
  await engine.tick();
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.status, "ACTIVE");
  assert.match(sale.lastError ?? "", /1 variant/);
  store.failVariants.clear();
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
});

test("reverts never give up and keep retrying", async () => {
  const { mem, store, time, engine, addSale, price } = setup({ maxActivationAttempts: 1 });
  addSale();
  await engine.tick();
  time.set("2026-11-01T12:00:00Z");
  store.failUpdates(10);
  for (let i = 0; i < 10; i += 1) {
    await engine.tick();
    time.advance(31 * 60_000);
  }
  assert.equal(mem.sales.get("sale_1")!.status, "REVERTING");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
});

test("no active subscription: sale does not start", async () => {
  const { mem, engine, addSale, price } = setup({ maxActivationAttempts: 1 });
  mem.setBilling(SHOP, false);
  addSale();
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "FAILED");
  assert.equal(price("11").price, "100.00");
});

test("no active subscription: the sale fails on the first try with a clear message and no retries", async () => {
  const { mem, engine, store, addSale } = setup();
  mem.setBilling(SHOP, false);
  addSale();
  await engine.tick();
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.status, "FAILED");
  assert.match(sale.lastError ?? "", /subscription/);
  assert.equal(mem.auditLog.find((a) => a.action === "sale.activation_failed")?.detail?.reason, "NO_ACTIVE_SUBSCRIPTION");
  assert.equal(sale.nextAttemptAt, null);
  assert.equal(mem.items.size, 0);
  assert.equal(store.calls.updates, 0);
});

test("ending still works after the subscription lapses", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  mem.setBilling(SHOP, false);
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
});

test("overlapping sales never discount the same variant twice", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale({ id: "sale_1" });
  await engine.tick();
  addSale({ id: "sale_2", startsAt: time.now(), endsAt: new Date("2026-11-01T11:00:00Z") });
  await engine.tick();
  assert.equal(mem.sales.get("sale_2")!.status, "ACTIVE");
  assert.equal(price("11").price, "80.00", "not 64.00");
  const s2Items = [...mem.items.values()].filter((i) => i.saleId === "sale_2");
  assert.ok(s2Items.every((i) => i.status === "SKIPPED"));

  time.set("2026-11-01T11:00:00Z");
  await engine.tick(); // sale_2 ends: must not touch sale_1 prices
  assert.equal(price("11").price, "80.00");
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(price("11").price, "100.00");
});

test("a shop leased by another worker is skipped", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  await mem.repo.claimShop(SHOP, "worker-b", new Date(time.now().getTime() + 60_000), time.now());
  const result = await engine.tick();
  assert.equal(result.skippedLocked, 1);
  assert.equal(price("11").price, "100.00");
  // Expired leases can be taken over (crashed worker).
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
});

test("a sale whose window passed while offline is marked failed, not started", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  time.set("2026-11-01T13:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "FAILED");
  assert.equal(price("11").price, "100.00");
});

test("too many variants fails permanently before touching prices", async () => {
  const { mem, engine, addSale, price } = setup({ maxVariantsPerSale: 1 });
  addSale();
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "FAILED");
  assert.match(mem.sales.get("sale_1")!.lastError ?? "", /more than 1 variants/);
  assert.equal(price("11").price, "100.00");
});

test("cancelled sales are never processed", async () => {
  const { mem, engine, addSale, price } = setup();
  addSale({ status: "CANCELLED" });
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "CANCELLED");
  assert.equal(price("11").price, "100.00");
});

test("a crash between Shopify write and bookkeeping is recovered on revert", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  // Simulate lost bookkeeping: item still PENDING although Shopify has the sale price.
  for (const item of mem.items.values()) item.status = "PENDING";
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
});

test("variants still discounted by a failed sale are not stacked by a new sale", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale({ id: "sale_1" });
  await engine.tick();
  // The app was uninstalled mid-sale: the sale is FAILED but its prices are still in Shopify.
  mem.sales.get("sale_1")!.status = "FAILED";
  addSale({ id: "sale_2", startsAt: time.now(), endsAt: new Date("2026-11-01T11:00:00Z") });
  await engine.tick();
  assert.equal(price("11").price, "80.00", "not 64.00");
  const s2Items = [...mem.items.values()].filter((i) => i.saleId === "sale_2");
  assert.ok(s2Items.every((i) => i.status === "SKIPPED" && i.message === BUSY_SKIP_MESSAGE));
});

test("a crash after restoring but before bookkeeping is recorded as reverted, not a conflict", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  // Shopify already has the originals back, but the items are still APPLIED (crash before the status write).
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "100.00";
  store.variants.get("gid://shopify/ProductVariant/11")!.compareAtPrice = null;
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  const item = [...mem.items.values()].find((i) => i.variantId.endsWith("/11"))!;
  assert.equal(item.status, "REVERTED");
  assert.equal(price("11").price, "100.00");
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
});

test("an activation retry leaves prices the merchant changed after the snapshot alone", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  store.failUpdates(1);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVATING");
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "120.00"; // merchant edit between attempts
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.equal(price("11").price, "120.00", "not the stale 80.00");
  assert.equal(price("12").price, "40.00");
  const item = [...mem.items.values()].find((i) => i.variantId.endsWith("/11"))!;
  assert.equal(item.status, "CONFLICT");

  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(price("11").price, "120.00", "merchant's price survives the end of the sale");
  assert.equal(price("12").price, "50.00");
});

test("an update applied by Shopify whose response was lost is not written twice", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  store.loseResponses(1);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVATING");
  assert.equal(price("11").price, "80.00");
  const updatesBefore = store.calls.updates;
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.equal(store.calls.updates, updatesBefore, "already-applied prices are recorded, not rewritten");
  assert.ok([...mem.items.values()].every((i) => i.status === "APPLIED"));
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
});

test("a worker that lost its shop lease stops before writing prices", async () => {
  const { mem, store, time, engine, addSale, price } = setup({ leaseMs: 60_000 });
  addSale();
  const realList = store.gateway.listTargetVariants;
  store.gateway.listTargetVariants = async (...args) => {
    // A slow snapshot: the lease expires and another instance takes over the shop.
    time.advance(61_000);
    await mem.repo.claimShop(SHOP, "worker-b", new Date(time.now().getTime() + 60_000), time.now());
    return realList(...args);
  };
  await engine.tick();
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
  assert.equal(store.calls.updates, 0);
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.attempts, 0, "losing the lease is not a failed attempt");
  assert.equal(mem.shopLock(SHOP).owner, "worker-b", "the new owner's lease is untouched");
});

test("a sale cancelled right after the worker read it is not started", async () => {
  const { mem, store, engine, addSale, price } = setup();
  addSale();
  const realGetSale = mem.repo.getSale;
  mem.repo.getSale = async (shop, saleId) => {
    const read = await realGetSale(shop, saleId);
    // The merchant's cancel lands between the worker's read and its first write.
    mem.sales.get(saleId)!.status = "CANCELLED";
    return read;
  };
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "CANCELLED");
  assert.equal(store.calls.updates, 0);
  assert.equal(mem.items.size, 0);
  assert.equal(price("11").price, "100.00");
});

test("an uninstall during activation is not overwritten by the worker", async () => {
  const { mem, store, engine, addSale } = setup();
  addSale();
  const realUpdate = store.gateway.updateVariantPrices;
  store.gateway.updateVariantPrices = async (productId, updates) => {
    mem.sales.get("sale_1")!.status = "FAILED"; // handleUninstall ran meanwhile
    return realUpdate(productId, updates);
  };
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "FAILED", "not overwritten with ACTIVE");
  // The written prices stay recorded, so a reinstall can offer to restore them.
  assert.ok([...mem.items.values()].some((i) => i.status === "APPLIED"));
});

test("memory repo lists items in the same order as the Prisma repo", async () => {
  const { mem } = setup();
  const item = (productId: string, variantId: string) => ({
    saleId: "s",
    shop: SHOP,
    productId,
    variantId,
    originalPrice: "1.00",
    originalCompareAtPrice: null,
    salePrice: "0.50",
    saleCompareAtPrice: "1.00",
    status: "PENDING" as const,
    message: null,
  });
  await mem.repo.insertItems([item("p2", "v1"), item("p1", "v9"), item("p1", "v2")]);
  const listed = await mem.repo.listItems("s", ["PENDING"]);
  assert.deepEqual(listed.map((i) => `${i.productId}/${i.variantId}`), ["p1/v2", "p1/v9", "p2/v1"]);
});

test("a paused shop's scheduled sales don't start, and start once resumed", async () => {
  const { mem, store, engine, addSale, price } = setup();
  addSale();
  mem.setPaused(SHOP, true);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "SCHEDULED");
  assert.equal(store.calls.updates, 0);
  assert.equal(mem.sales.get("sale_1")!.attempts, 0, "pausing isn't a failed attempt");

  mem.setPaused(SHOP, false);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.equal(price("11").price, "80.00");
});

test("prices are still restored while a shop is paused", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  await engine.tick();
  mem.setPaused(SHOP, true);
  mem.setBilling(SHOP, false); // pausing also cancels the plan
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
});

test("a sale already starting when the shop is paused is rolled back, not left running", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  const realList = store.gateway.listTargetVariants;
  store.gateway.listTargetVariants = async (...args) => {
    mem.setPaused(SHOP, true); // the merchant pauses while the sale is being snapshotted
    return realList(...args);
  };
  await engine.tick();
  store.gateway.listTargetVariants = realList;
  assert.equal(mem.sales.get("sale_1")!.status, "REVERTING");
  assert.match(mem.sales.get("sale_1")!.lastError ?? "", /paused/);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
  assert.equal(price("12").price, "50.00");
  void time;
});

test("an ACTIVATING sale of a paused shop is rolled back on the next pass", async () => {
  const { mem, store, time, engine, addSale, price } = setup();
  addSale();
  store.failUpdates(1);
  await engine.tick(); // ACTIVATING, waiting to retry
  mem.setPaused(SHOP, true);
  time.advance(61_000);
  await engine.tick();
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(price("11").price, "100.00");
});

test("the end-of-sale audit records restored and conflicting variants for support", async () => {
  const { mem, store, time, engine, addSale } = setup();
  addSale();
  await engine.tick();
  store.variants.get("gid://shopify/ProductVariant/11")!.price = "75.00"; // merchant edit
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  const entry = mem.auditLog.find((e) => e.action === "sale.reverted")!;
  assert.deepEqual(entry.detail, { restored: 1, conflicts: 1 });
});

test("a paused shop's sale whose whole window passed is marked missed, not left scheduled", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  mem.setPaused(SHOP, true);
  time.set("2026-11-01T13:00:00Z"); // start and end both passed while paused
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "FAILED");
  assert.match(mem.sales.get("sale_1")!.lastError ?? "", /window passed/);
  assert.equal(price("11").price, "100.00");
});

// The Plan page tells merchants this; change its text if this behaviour changes.
test("a sale whose start passed during a pause starts after resume while its end is still ahead", async () => {
  const { mem, time, engine, addSale, price } = setup();
  addSale();
  mem.setPaused(SHOP, true);
  time.set("2026-11-01T11:00:00Z"); // start passed, end (12:00) still ahead
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "SCHEDULED");
  assert.equal(price("11").price, "100.00");

  mem.setPaused(SHOP, false);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.notEqual(price("11").price, "100.00");
});

test("a snapshot taken by a worker that lost its lease is not saved", async () => {
  const { mem, store, time, engine, addSale } = setup({ leaseMs: 60_000 });
  addSale();
  const realList = store.gateway.listTargetVariants;
  store.gateway.listTargetVariants = async (...args) => {
    time.advance(61_000);
    await mem.repo.claimShop(SHOP, "worker-b", new Date(time.now().getTime() + 60_000), time.now());
    return realList(...args);
  };
  await engine.tick();
  assert.equal(mem.items.size, 0, "worker-b takes its own snapshot");
  assert.ok(!mem.auditLog.some((e) => e.action === "sale.snapshot"));
});

test("a thrown HTTP response is recorded with its status, not as [object Response], and still retries", async () => {
  let failing = true;
  const store = createFakeStore();
  const { mem, time, engine, addSale } = setup({
    gateway: async () => {
      if (failing) throw new Response(null, { status: 500, statusText: "Internal Server Error" });
      return store.gateway;
    },
  });
  store.addProduct("gid://shopify/Product/1", [{ id: "gid://shopify/ProductVariant/11", price: "100.00" }]);
  addSale();
  const sale = () => mem.sales.get("sale_1")!;

  await engine.tick();
  assert.equal(sale().status, "ACTIVATING");
  assert.equal(sale().lastError, "Shopify request failed (HTTP 500 Internal Server Error)");

  failing = false;
  time.advance(61_000);
  await engine.tick();
  assert.equal(sale().status, "ACTIVE");

  failing = true;
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(sale().status, "REVERTING");
  assert.equal(sale().lastError, "Restoring prices, will retry: Shopify request failed (HTTP 500 Internal Server Error)");
});

test("a thrown value without a message never reaches the merchant as [object ...]", async () => {
  const { mem, engine, addSale } = setup({
    gateway: async () => {
      throw { code: "boom" };
    },
  });
  addSale();
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.lastError, "Unexpected error");
});

test("a sale that blocks codes marks its variants while it runs and clears them after", async () => {
  const { time, engine, store, addSale } = setup();
  addSale({ blockCodes: true });
  await engine.tick();
  assert.deepEqual([...store.blocked].sort(), ["gid://shopify/ProductVariant/11", "gid://shopify/ProductVariant/12"]);
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(store.blocked.size, 0);
});

test("a sale that allows codes marks nothing", async () => {
  const { engine, store, addSale } = setup();
  addSale();
  await engine.tick();
  assert.equal(store.blocked.size, 0);
});

test("variants are marked before any price is written", async () => {
  const { engine, store, addSale } = setup();
  addSale({ blockCodes: true });
  await engine.tick();
  assert.equal(store.events[0], "mark");
  assert.ok(store.events.indexOf("mark") < store.events.indexOf("price"));
});

test("if marking fails the sale fails at once and no price is touched", async () => {
  const { mem, engine, store, addSale, price } = setup();
  addSale({ blockCodes: true });
  store.failMarks(1);
  await engine.tick();
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.status, "FAILED");
  assert.match(sale.lastError ?? "", /discount code/i);
  assert.doesNotMatch(sale.lastError ?? "", /simulated|Shopify is unavailable/, "raw Shopify text is not shown to the merchant");
  assert.equal(mem.auditLog.find((a) => a.action === "sale.activation_failed")?.detail?.reason, "CODE_BLOCK_MARK_FAILED");
  assert.deepEqual([price("11").price, price("12").price], ["100.00", "50.00"]);
  assert.equal(store.events.includes("price"), false);
  assert.equal(store.blocked.size, 0);
  assert.equal([...mem.items.values()].filter((i) => i.status === "PENDING").length, 0, "no item is left waiting");
});

test("a variant whose price write is rejected is not left marked", async () => {
  const { mem, engine, store, addSale } = setup();
  store.failVariants.add("gid://shopify/ProductVariant/12");
  addSale({ blockCodes: true });
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.deepEqual([...store.blocked], ["gid://shopify/ProductVariant/11"]);
});

test("a resumed activation marks again before it writes the remaining prices", async () => {
  const { mem, time, engine, store, addSale } = setup();
  addSale({ blockCodes: true });
  store.failUpdates(1);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVATING");
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "ACTIVE");
  assert.equal(store.blocked.size, 2);
  assert.equal(store.events.filter((e) => e === "mark").length, 2);
});

test("a failed unmark keeps the sale restoring until it works", async () => {
  const { mem, time, engine, store, addSale, price } = setup();
  addSale({ blockCodes: true });
  await engine.tick();
  assert.equal(store.blocked.size, 2);

  time.set("2026-11-01T12:00:00Z");
  store.failMarks(1);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "REVERTING");
  assert.equal(price("11").price, "100.00", "prices are restored even though unmarking failed");
  time.advance(61_000);
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.equal(store.blocked.size, 0);
});

test("a sale that blocks codes fails at once, with nothing changed, if code blocking can't be made active", async () => {
  const { mem, engine, store, addSale, price } = setup();
  addSale({ blockCodes: true });
  store.failEnsure("The discount function is not installed");
  await engine.tick();
  const sale = mem.sales.get("sale_1")!;
  assert.equal(sale.status, "FAILED");
  assert.match(sale.lastError ?? "", /discount code/i);
  assert.doesNotMatch(sale.lastError ?? "", /not installed/, "raw Shopify text is not shown to the merchant");
  assert.equal(mem.auditLog.find((a) => a.action === "sale.activation_failed")?.detail?.reason, "CODE_BLOCK_DISCOUNT_UNAVAILABLE");
  assert.equal(mem.items.size, 0);
  assert.deepEqual([price("11").price, price("12").price], ["100.00", "50.00"]);
  assert.equal(store.events.length, 0);
});

test("code blocking is checked when the sale starts, and only for sales that block codes", async () => {
  const { time, engine, store, addSale } = setup();
  addSale({ id: "sale_a", blockCodes: true });
  await engine.tick();
  assert.equal(store.ensureCalls(), 1);
  const second = setup();
  second.addSale();
  await second.engine.tick();
  assert.equal(second.store.ensureCalls(), 0);
  // Ending a sale never needs it, even when it can't be made active.
  store.failEnsure("broken");
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(store.ensureCalls(), 1);
});

test("an edited price still has its code block cleared, and a deleted variant doesn't stall the end", async () => {
  const { mem, time, engine, store, addSale, price } = setup();
  addSale({ blockCodes: true });
  await engine.tick();
  price("11").price = "95.00";
  store.variants.delete("gid://shopify/ProductVariant/12");
  time.set("2026-11-01T12:00:00Z");
  await engine.tick();
  assert.equal(mem.sales.get("sale_1")!.status, "COMPLETED");
  assert.deepEqual([...store.blocked], ["gid://shopify/ProductVariant/12"], "only the deleted variant is left");
});
