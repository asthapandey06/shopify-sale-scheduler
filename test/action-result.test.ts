import { test } from "node:test";
import assert from "node:assert/strict";
import { saleWasDeleted } from "../app/lib/action-result.ts";

test("only a deleted-sale result stops the sale page from reloading", () => {
  assert.equal(saleWasDeleted({ ok: true, message: "Sale deleted", deleted: true }), true);
  assert.equal(saleWasDeleted({ ok: true, message: "Sale cancelled" }), false);
  assert.equal(saleWasDeleted({ ok: false, message: "No", deleted: "yes" }), false);
  assert.equal(saleWasDeleted(undefined), false);
  assert.equal(saleWasDeleted(null), false);
});
