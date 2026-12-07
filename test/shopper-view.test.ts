import { test } from "node:test";
import assert from "node:assert/strict";
import { checkShopperView, previewPrices, reviewShownDiscounts } from "../app/lib/shopper-view.ts";
import { createFakeStore } from "./helpers.ts";

const percent20 = { discountType: "PERCENTAGE", discountValue: "20", rounding: "NONE", currencyCode: "USD" } as const;
const variant = (id: string, price: string, compareAtPrice: string | null = null) => ({
  id,
  productId: `gid://shopify/Product/${id}`,
  price,
  compareAtPrice,
});

test("a higher existing compare-at price makes the discount look bigger than chosen", () => {
  const review = reviewShownDiscounts([variant("1", "785.95", "885.95"), variant("2", "729.95")], percent20);
  assert.equal(review.checked, 2);
  assert.equal(review.affected, 1);
  assert.deepEqual(review.examples, [
    {
      productId: "gid://shopify/Product/1",
      salePrice: "628.76",
      compareAtPrice: "885.95",
      givenPercent: 20,
      shownPercent: 29,
    },
  ]);
});

test("no warning without a higher compare-at price, or when the variant would be skipped", () => {
  const review = reviewShownDiscounts(
    [variant("1", "100.00"), variant("2", "100.00", "90.00"), variant("3", "100.00", "100.00"), variant("4", "0.00", "50.00")],
    percent20,
  );
  assert.equal(review.checked, 3);
  assert.equal(review.affected, 0);
});

test("fixed amounts are compared as percentages too", () => {
  const review = reviewShownDiscounts([variant("1", "100.00", "200.00")], {
    ...percent20,
    discountType: "FIXED_AMOUNT",
    discountValue: "50",
  });
  assert.equal(review.examples[0].givenPercent, 50);
  assert.equal(review.examples[0].shownPercent, 75);
});

test("examples are limited to the three biggest gaps", () => {
  const variants = ["110.00", "300.00", "150.00", "200.00"].map((compareAt, i) => variant(String(i), "100.00", compareAt));
  const review = reviewShownDiscounts(variants, percent20);
  assert.equal(review.affected, 4);
  assert.deepEqual(review.examples.map((e) => e.compareAtPrice), ["300.00", "200.00", "150.00"]);
});

const request = {
  discountType: "PERCENTAGE",
  discountValue: "20",
  rounding: "NONE",
  targetType: "PRODUCTS",
  targetIds: ["gid://shopify/Product/1"],
} as const;

function storeWithMarkedDownVariant() {
  const store = createFakeStore();
  store.addProduct("gid://shopify/Product/1", [
    { id: "gid://shopify/ProductVariant/11", price: "80.00", compareAtPrice: "100.00" },
    { id: "gid://shopify/ProductVariant/12", price: "80.00" },
  ]);
  return store;
}

test("the store check reads current prices and never writes", async () => {
  const store = storeWithMarkedDownVariant();
  const review = await checkShopperView(store.gateway, request);
  assert.equal(review?.affected, 1);
  assert.equal(review?.partial, false);
  assert.equal(store.calls.updates, 0);
});

test("a large selection is only partly checked, and says so", async () => {
  const review = await checkShopperView(storeWithMarkedDownVariant().gateway, request, { limit: 1 });
  assert.equal(review?.checked, 1);
  assert.equal(review?.partial, true);
});

test("a failed or slow lookup never blocks scheduling", async () => {
  const store = storeWithMarkedDownVariant();
  const failing = { ...store.gateway, listTargetVariants: async () => Promise.reject(new Error("down")) };
  assert.equal(await checkShopperView(failing, request), null);
  const hanging = { ...store.gateway, listTargetVariants: () => new Promise<never>(() => {}) };
  assert.equal(await checkShopperView(hanging, request, { timeoutMs: 20 }), null);
});

test("the preview lists each variant's sale price and what shoppers see, without writing", async () => {
  const store = storeWithMarkedDownVariant();
  const preview = await previewPrices(store.gateway, request);
  assert.deepEqual(preview?.rows, [
    {
      variantId: "gid://shopify/ProductVariant/11",
      productId: "gid://shopify/Product/1",
      price: "80.00",
      salePrice: "64.00",
      wasPrice: "100.00",
      givenPercent: 20,
      shownPercent: 36,
      note: null,
    },
    {
      variantId: "gid://shopify/ProductVariant/12",
      productId: "gid://shopify/Product/1",
      price: "80.00",
      salePrice: "64.00",
      wasPrice: "80.00",
      givenPercent: 20,
      shownPercent: 20,
      note: null,
    },
  ]);
  assert.equal(preview?.currencyCode, "USD");
  assert.equal(preview?.partial, false);
  assert.equal(store.calls.updates, 0);
});

test("the preview says why a variant would not change", async () => {
  const preview = await previewPrices(
    storeWithMarkedDownVariant().gateway,
    { ...request, discountType: "FIXED_AMOUNT", discountValue: "90" },
    { onSaleNow: async () => new Set(["gid://shopify/ProductVariant/11"]) },
  );
  assert.deepEqual(
    preview?.rows.map((r) => [r.salePrice, r.note]),
    [
      [null, "In a running sale now"],
      [null, "Discount is larger than the price"],
    ],
  );
});

test("the preview is limited, and returns nothing when prices can't be read", async () => {
  const store = storeWithMarkedDownVariant();
  const limited = await previewPrices(store.gateway, request, { limit: 1 });
  assert.equal(limited?.rows.length, 1);
  assert.equal(limited?.partial, true);
  const failing = { ...store.gateway, listTargetVariants: async () => Promise.reject(new Error("down")) };
  assert.equal(await previewPrices(failing, request), null);
});

test("variants in a running sale are left out: their compare-at price is temporary", async () => {
  const review = await checkShopperView(storeWithMarkedDownVariant().gateway, request, {
    onSaleNow: async () => new Set(["gid://shopify/ProductVariant/11"]),
  });
  assert.equal(review?.checked, 1);
  assert.equal(review?.affected, 0);
});
