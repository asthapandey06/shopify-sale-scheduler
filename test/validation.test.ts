import { test } from "node:test";
import assert from "node:assert/strict";
import { discountValueError, normalizeDiscountValue, parseSaleInput } from "../app/lib/validation.ts";

const NOW = new Date("2026-11-01T10:00:00Z");
const valid = {
  name: "Sale",
  discountType: "PERCENTAGE",
  discountValue: "20",
  targetType: "PRODUCTS",
  targets: [{ id: "gid://shopify/Product/1", title: "Shirt" }],
  startsAt: "2026-11-01T12:00:00Z",
  endsAt: "2026-11-02T12:00:00Z",
};

test("each kind of mistyped number gets its own message", () => {
  const cases: [string, RegExp][] = [
    [".5", /Start with a digit/],
    ["5%", /without %/],
    ["1,5", /dot/],
    ["1e3", /without letters/],
    ["1 5", /spaces/],
    ["-5", /above 0/],
    ["", /Enter a number/],
    ["1.2.3", /like 12 or 12\.5/],
    ["12.555", /up to 2 decimals/],
  ];
  for (const [input, message] of cases) {
    assert.match(discountValueError("PERCENTAGE", input) ?? "", message, `input "${input}"`);
  }
  assert.equal(discountValueError("PERCENTAGE", "12.5"), null);
  assert.equal(discountValueError("PERCENTAGE", "0"), "Enter a percentage above 0 and up to 90");
});

test("a fixed amount follows the currency's decimals", () => {
  assert.equal(discountValueError("FIXED_AMOUNT", "5.125", "KWD"), null);
  assert.match(discountValueError("FIXED_AMOUNT", "5.1255", "KWD") ?? "", /up to 3 decimals/);
  assert.match(discountValueError("FIXED_AMOUNT", "5.125", "USD") ?? "", /up to 2 decimals/);
  assert.match(discountValueError("FIXED_AMOUNT", "5.5", "JPY") ?? "", /whole number/);
  assert.equal(discountValueError("FIXED_AMOUNT", "500", "JPY"), null);
  // A percent is never limited by the currency.
  assert.equal(discountValueError("PERCENTAGE", "12.55", "JPY"), null);
});

test("leading zeros are removed from the saved value", () => {
  assert.equal(normalizeDiscountValue("007"), "7");
  assert.equal(normalizeDiscountValue("00.5"), "0.5");
  assert.equal(normalizeDiscountValue("0"), "0");
  const r = parseSaleInput({ ...valid, discountValue: "007" }, NOW);
  assert.ok(r.ok);
  assert.equal(r.value.discountValue, "7");
  const kwd = parseSaleInput({ ...valid, discountType: "FIXED_AMOUNT", discountValue: "1.250" }, NOW, { currencyCode: "KWD" });
  assert.ok(kwd.ok);
  assert.equal(parseSaleInput({ ...valid, discountType: "FIXED_AMOUNT", discountValue: "1.250" }, NOW).ok, false);
});

test("start immediately uses the server clock, whatever the browser sent", () => {
  const skewed = { ...valid, startNow: true, startsAt: "2026-11-01T08:00:00Z" };
  const r = parseSaleInput(skewed, NOW);
  assert.ok(r.ok);
  assert.equal(r.value.startsAt.getTime(), NOW.getTime());
  // Without the flag the old rule still rejects a start that is long past.
  const late = parseSaleInput({ ...valid, startsAt: "2026-11-01T08:00:00Z" }, NOW);
  assert.equal(late.ok, false);
  // A fast browser clock can't make a "start now" sale wait.
  const fast = parseSaleInput({ ...valid, startNow: true, startsAt: "2026-11-01T11:00:00Z" }, NOW);
  assert.ok(fast.ok);
  assert.equal(fast.value.startsAt.getTime(), NOW.getTime());
});
