import { test } from "node:test";
import assert from "node:assert/strict";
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
