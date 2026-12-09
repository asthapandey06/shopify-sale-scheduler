import { test } from "node:test";
import assert from "node:assert/strict";
import { capList } from "../app/lib/paging.ts";
import { isSalePath, notFoundCopy } from "../app/lib/not-found.ts";

test("a long list is cut at the limit and says so", () => {
  assert.deepEqual(capList([1, 2, 3], 3), { items: [1, 2, 3], more: false });
  assert.deepEqual(capList([1, 2, 3, 4], 3), { items: [1, 2, 3], more: true });
  assert.deepEqual(capList([], 3), { items: [], more: false });
});

test("only a sale address says 'Sale not found'", () => {
  assert.equal(notFoundCopy("/app/sales/abc123").title, "Sale not found");
  assert.equal(notFoundCopy("/app/sales/abc123/").title, "Sale not found");
  assert.equal(notFoundCopy("/app/foo").title, "Page not found");
  assert.equal(notFoundCopy("/app/sales").title, "Page not found");
  assert.equal(notFoundCopy("/app/sales/new/extra").title, "Page not found");
  assert.equal(isSalePath("/app/sales/new"), false);
});
