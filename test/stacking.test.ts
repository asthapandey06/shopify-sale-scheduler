import { test } from "node:test";
import assert from "node:assert/strict";
import { checkSale } from "../app/lib/shopper-view.ts";
import { groupStacked, reviewStacking, type DiscountItems, type DiscountReader, type StoreDiscount } from "../app/lib/stacking.ts";
import { createDiscountReader } from "../app/services/discount-reader.server.ts";
import { createFakeStore } from "./helpers.ts";

const sale = {
  discountType: "PERCENTAGE",
  discountValue: "20",
  rounding: "NONE",
  currencyCode: "USD",
  startsAt: new Date("2027-01-10T00:00:00Z"),
  endsAt: new Date("2027-01-12T00:00:00Z"),
} as const;

const variants = [
  { id: "v1", productId: "p1", price: "100.00", compareAtPrice: null },
  { id: "v2", productId: "p2", price: "50.00", compareAtPrice: null },
];

const discount = (id: string, over: Partial<StoreDiscount> = {}): StoreDiscount => ({
  id,
  label: id,
  automatic: false,
  startsAt: "2027-01-01T00:00:00Z",
  endsAt: null,
  value: { type: "percentage", fraction: 0.15 },
  ...over,
});

function reader(discounts: StoreDiscount[], items: Record<string, DiscountItems> = {}, partial = false): DiscountReader {
  return {
    listDiscounts: async () => ({ discounts, partial }),
    discountItems: async (id) => items[id] ?? { type: "all" },
    productCollections: async () => new Map([["p2", new Set(["c1"])]]),
  };
}

test("a code on top of a sale is shown with the real total", async () => {
  const review = await reviewStacking(reader([discount("WELCOME15")]), variants, sale);
  assert.equal(review.discounts[0].variants, 2);
  assert.deepEqual(review.discounts[0].example, {
    productId: "p1",
    price: "100.00",
    salePrice: "80.00",
    finalPrice: "68.00",
    salePercent: 20,
    totalPercent: 32,
  });
  assert.equal(review.partial, false);
});

test("only discounts that can be used while the sale runs count", async () => {
  const review = await reviewStacking(
    reader([
      discount("ended", { endsAt: "2027-01-10T00:00:00Z" }),
      discount("later", { startsAt: "2027-01-12T00:00:00Z" }),
      discount("during", { startsAt: "2027-01-11T00:00:00Z" }),
    ]),
    variants,
    sale,
  );
  assert.deepEqual(review.discounts.map((d) => d.label), ["during"]);
});

test("discounts limited to products, variants or collections match only those", async () => {
  const review = await reviewStacking(
    reader([discount("byProduct"), discount("byVariant"), discount("byCollection"), discount("other")], {
      byProduct: { type: "products", productIds: ["p1"], variantIds: [], complete: true },
      byVariant: { type: "products", productIds: [], variantIds: ["v2"], complete: true },
      byCollection: { type: "collections", collectionIds: ["c1"], complete: true },
      other: { type: "products", productIds: ["p9"], variantIds: [], complete: true },
    }),
    variants,
    sale,
  );
  assert.deepEqual(
    review.discounts.map((d) => [d.label, d.variants, d.example.productId]).sort(),
    [["byCollection", 1, "p2"], ["byProduct", 1, "p1"], ["byVariant", 1, "p2"]],
  );
});

test("fixed amounts: per item is calculated, per order is not guessed, automatic comes first", async () => {
  const review = await reviewStacking(
    reader([
      discount("ORDER", { value: { type: "amount", amount: "10.0", eachItem: false } }),
      discount("auto", { automatic: true, value: { type: "amount", amount: "200.0", eachItem: true } }),
    ]),
    variants,
    sale,
  );
  assert.deepEqual(
    review.discounts.map((d) => [d.label, d.example.finalPrice, d.example.totalPercent]),
    [["auto", "0.00", 100], ["ORDER", null, null]],
  );
});

test("an unfinished list is reported, and a sale that changes nothing reads no discounts", async () => {
  const limited = await reviewStacking(
    reader([discount("x")], { x: { type: "products", productIds: [], variantIds: [], complete: false } }),
    variants,
    sale,
  );
  assert.equal(limited.partial, true);
  const untouched: DiscountReader = {
    ...reader([]),
    listDiscounts: async () => assert.fail("should not be called"),
  };
  const none = await reviewStacking(untouched, variants, { ...sale, discountType: "FIXED_AMOUNT", discountValue: "500" });
  assert.deepEqual(none.discounts, []);
});

test("when discounts can't be read, the price check still works", async () => {
  const store = createFakeStore();
  store.addProduct("gid://shopify/Product/1", [{ id: "gid://shopify/ProductVariant/11", price: "80.00", compareAtPrice: "100.00" }]);
  const denied: DiscountReader = { ...reader([]), listDiscounts: async () => Promise.reject(new Error("ACCESS_DENIED")) };
  const result = await checkSale(
    store.gateway,
    { reader: denied, startsAt: sale.startsAt, endsAt: sale.endsAt },
    { ...sale, targetType: "PRODUCTS", targetIds: ["gid://shopify/Product/1"] },
  );
  assert.equal(result.stacking, null);
  assert.equal(result.discountsUnchecked, true, "the merchant is told the check didn't run");
  assert.equal(result.shopper?.affected, 1);
  assert.equal(store.calls.updates, 0);
});

test("the Shopify reader keeps amount-off discounts and reads what they apply to", async () => {
  const value = { __typename: "DiscountPercentage", percentage: 0.15 };
  const responses: Record<string, unknown> = {
    PriceTideDiscounts: {
      discountNodes: {
        pageInfo: { hasNextPage: false, endCursor: null },
        nodes: [
          {
            id: "d1",
            discount: {
              __typename: "DiscountCodeBasic",
              title: "Welcome",
              startsAt: "2027-01-01T00:00:00Z",
              endsAt: null,
              codes: { nodes: [{ code: "WELCOME15" }] },
              customerGets: { appliesOnOneTimePurchase: true, value },
            },
          },
          { id: "d2", discount: { __typename: "DiscountCodeFreeShipping" } },
          {
            id: "d3",
            discount: {
              __typename: "DiscountAutomaticBasic",
              title: "Subscribers",
              startsAt: "2027-01-01T00:00:00Z",
              customerGets: { appliesOnOneTimePurchase: false, value },
            },
          },
        ],
      },
    },
    PriceTideDiscountItems: {
      discountNode: {
        discount: {
          customerGets: {
            items: { __typename: "DiscountCollections", collections: { pageInfo: { hasNextPage: false }, nodes: [{ id: "c1" }] } },
          },
        },
      },
    },
  };
  const admin = {
    graphql: async (operation: string) => {
      const name = /query (\w+)/.exec(operation)![1];
      return new Response(JSON.stringify({ data: responses[name] }));
    },
  } as unknown as Parameters<typeof createDiscountReader>[0];
  const shopify = createDiscountReader(admin, "a.myshopify.com");
  const listed = await shopify.listDiscounts();
  assert.deepEqual(listed.discounts, [
    {
      id: "d1",
      label: "WELCOME15",
      automatic: false,
      startsAt: "2027-01-01T00:00:00Z",
      endsAt: null,
      value: { type: "percentage", fraction: 0.15 },
    },
  ]);
  assert.deepEqual(await shopify.discountItems("d1"), { type: "collections", collectionIds: ["c1"], complete: true });
});

test("a discount check that finishes, or was not asked for, is not reported as unchecked", async () => {
  const store = createFakeStore();
  store.addProduct("gid://shopify/Product/1", [{ id: "gid://shopify/ProductVariant/11", price: "80.00" }]);
  const request = { ...sale, targetType: "PRODUCTS", targetIds: ["gid://shopify/Product/1"] } as const;
  const ok = await checkSale(store.gateway, { reader: reader([]), startsAt: sale.startsAt, endsAt: sale.endsAt }, request);
  assert.equal(ok.discountsUnchecked, false);
  const notAsked = await checkSale(store.gateway, null, request);
  assert.equal(notAsked.discountsUnchecked, false);
});

test("a timed-out discount check is reported as unchecked", async () => {
  const store = createFakeStore();
  store.addProduct("gid://shopify/Product/1", [{ id: "gid://shopify/ProductVariant/11", price: "80.00" }]);
  const slow: DiscountReader = { ...reader([]), listDiscounts: () => new Promise(() => {}) };
  const result = await checkSale(
    store.gateway,
    { reader: slow, startsAt: sale.startsAt, endsAt: sale.endsAt },
    { ...sale, targetType: "PRODUCTS", targetIds: ["gid://shopify/Product/1"] },
    { timeoutMs: 20 },
  );
  assert.equal(result.stacking, null);
  assert.equal(result.discountsUnchecked, true);
});

test("with codes blocked, codes are listed apart from automatic discounts", async () => {
  const found = (await reviewStacking(reader([discount("CODE10"), discount("Auto", { automatic: true })]), variants, sale)).discounts;
  const blocked = groupStacked(found, true);
  assert.deepEqual(blocked.apply.map((d) => d.label), ["Auto"]);
  assert.deepEqual(blocked.rejected.map((d) => d.label), ["CODE10"]);
  const allowed = groupStacked(found, false);
  assert.equal(allowed.apply.length, 2);
  assert.equal(allowed.rejected.length, 0);
});
