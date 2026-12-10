import { test } from "node:test";
import assert from "node:assert/strict";
import { describeDiscount, formatMoney, formatPercent, shortenName, TABLE_NAME_MAX } from "../app/lib/format.ts";

// Regression (QA PT-15): "5000 off" for a sale that has no currency yet.
test("a fixed discount is formatted with or without a known currency", () => {
  assert.equal(describeDiscount("FIXED_AMOUNT", "5000", null), "5,000.00 off");
  assert.equal(describeDiscount("FIXED_AMOUNT", "50", "USD"), "$50.00 off");
  assert.equal(describeDiscount("PERCENTAGE", "20", null), "20% off");
});

test("formatMoney keeps unreadable amounts as they are and survives an unknown currency", () => {
  assert.equal(formatMoney("abc", "USD"), "abc");
  assert.equal(formatMoney("5", "XXXX"), "5 XXXX");
});

test("an empty amount is not shown as zero", () => {
  assert.equal(formatMoney("", null), "");
  assert.equal(formatMoney("  ", "USD"), "  ");
});

test("a percent keeps up to 2 decimals and drops trailing zeros", () => {
  assert.equal(formatPercent(12.5), "12.5");
  assert.equal(formatPercent(0.15 * 100), "15");
  assert.equal(formatPercent(12.556), "12.56");
  assert.equal(formatPercent(7), "7");
});

// Regression (QA strip test E11): an 80-character sale name widened the table and wrapped the dates.
test("long sale names are cut to the table limit with an ellipsis", () => {
  const long = "QA-Strip-Now with a deliberately long sale name to test the review link wrapping";
  const short = shortenName(long);
  assert.equal(Array.from(short).length <= TABLE_NAME_MAX, true);
  assert.equal(short.endsWith("…"), true);
  assert.equal(long.startsWith(short.slice(0, -1)), true);
});

test("names within the limit are shown unchanged", () => {
  assert.equal(shortenName("Winter sale"), "Winter sale");
  assert.equal(shortenName("a".repeat(TABLE_NAME_MAX)), "a".repeat(TABLE_NAME_MAX));
});

test("cutting never splits an emoji or leaves a space before the ellipsis", () => {
  assert.equal(shortenName("🎉🎉🎉🎉🎉", 3), "🎉🎉…");
  assert.equal(shortenName("ab cd", 4), "ab…");
});
