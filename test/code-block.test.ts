import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { CODE_BLOCK_KEY, CODE_BLOCK_NAMESPACE } from "../app/lib/code-block-marker.ts";
import { createShopifyGateway } from "../app/services/shopify-gateway.server.ts";
import { cartLinesDiscountsGenerateRun } from "../extensions/saleahead-no-codes/src/cart_lines_discounts_generate_run.js";
import { CODE_BLOCK_TITLE, ensureCodeBlockDiscount } from "../app/services/code-block.server.ts";

const line = (value: string | null) => ({ merchandise: { noCodes: value === null ? null : { value } } });
const codes = [
  { code: "WELCOME15", rejectable: true },
  { code: "LOCKED", rejectable: false },
];

test("the checkout Function rejects rejectable codes when a marked item is in the cart", () => {
  const result = cartLinesDiscountsGenerateRun({ cart: { lines: [line(null), line("true")] }, enteredDiscountCodes: codes });
  assert.deepEqual(result.operations[0]?.enteredDiscountCodesReject.codes, [{ code: "WELCOME15" }]);
});

test("the checkout Function leaves codes alone without a marked item", () => {
  const result = cartLinesDiscountsGenerateRun({ cart: { lines: [line(null), line("false"), { merchandise: {} }] }, enteredDiscountCodes: codes });
  assert.deepEqual(result.operations, []);
});

function fakeAdmin(nodes: unknown[], userErrors: { message: string }[] = []) {
  const names: string[] = [];
  const admin = {
    graphql: async (operation: string) => {
      const name = /(?:query|mutation) (\w+)/.exec(operation)![1];
      names.push(name);
      const data =
        name === "SaleAheadCodeBlock"
          ? { discountNodes: { nodes } }
          : name === "SaleAheadActivateCodeBlock"
            ? { discountAutomaticActivate: { userErrors } }
            : { discountAutomaticAppCreate: { userErrors } };
      return new Response(JSON.stringify({ data }));
    },
  } as unknown as Parameters<typeof ensureCodeBlockDiscount>[0];
  return { admin, names };
}

const existing = (status: string) => ({ id: "gid://shopify/DiscountNode/1", discount: { title: CODE_BLOCK_TITLE, status } });

test("the Function's automatic discount is created once, or switched back on", async () => {
  const missing = fakeAdmin([]);
  await ensureCodeBlockDiscount(missing.admin, "s");
  assert.deepEqual(missing.names, ["SaleAheadCodeBlock", "SaleAheadCreateCodeBlock"]);
  const active = fakeAdmin([existing("ACTIVE")]);
  await ensureCodeBlockDiscount(active.admin, "s");
  assert.deepEqual(active.names, ["SaleAheadCodeBlock"]);
  const off = fakeAdmin([existing("EXPIRED")]);
  await ensureCodeBlockDiscount(off.admin, "s");
  assert.deepEqual(off.names, ["SaleAheadCodeBlock", "SaleAheadActivateCodeBlock"]);
  await assert.rejects(ensureCodeBlockDiscount(fakeAdmin([], [{ message: "no function" }]).admin, "s"), /no function/);
});

test("the Function reads the same metafield namespace and key that the app writes", async () => {
  const graphql = readFileSync(
    new URL("../extensions/saleahead-no-codes/src/cart_lines_discounts_generate_run.graphql", import.meta.url),
    "utf8",
  );
  const read = /metafield\(\s*namespace:\s*"([^"]*)"\s*,\s*key:\s*"([^"]*)"\s*\)/.exec(graphql);
  assert.ok(read, "the Function query must name the metafield namespace and key");
  assert.deepEqual([read[1], read[2]], [CODE_BLOCK_NAMESPACE, CODE_BLOCK_KEY]);

  let written: { namespace?: string; key?: string }[] = [];
  const admin = {
    graphql: async (_q: string, options?: { variables?: { metafields: typeof written } }) => {
      written = options?.variables?.metafields ?? [];
      return new Response(JSON.stringify({ data: { metafieldsSet: { userErrors: [] } } }));
    },
  } as unknown as Parameters<typeof createShopifyGateway>[0];
  await createShopifyGateway(admin, "s").setCodeBlock(["gid://shopify/ProductVariant/1"], true);
  assert.deepEqual([written[0]?.namespace, written[0]?.key], [CODE_BLOCK_NAMESPACE, CODE_BLOCK_KEY]);
});
