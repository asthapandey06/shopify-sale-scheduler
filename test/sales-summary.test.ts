import { test } from "node:test";
import assert from "node:assert/strict";
import { buildSummaryTiles, plural, type SalesSummaryData } from "../app/lib/sales-summary.ts";

const empty: SalesSummaryData = {
  running: 0,
  nextEndsAt: null,
  scheduled: 0,
  nextStartsAt: null,
  attention: 0,
  firstAttention: null,
  variantsOnSale: 0,
};

function tile(data: Partial<SalesSummaryData>, paused = false, key = "running") {
  const found = buildSummaryTiles({ ...empty, ...data }, { paused }).find((t) => t.key === key);
  assert.ok(found);
  return found;
}

test("shows four tiles in a fixed order", () => {
  assert.deepEqual(
    buildSummaryTiles(empty, { paused: false }).map((t) => t.heading),
    ["Running now", "Next up", "Needs attention", "Variants on sale now"],
  );
});

test("a quiet shop shows zeros with plain wording and no badge", () => {
  const tiles = buildSummaryTiles(empty, { paused: false });
  assert.deepEqual(
    tiles.map((t) => [t.value, t.detail]),
    [
      [0, { kind: "text", text: "No sales running" }],
      [0, { kind: "text", text: "Nothing scheduled" }],
      [0, { kind: "text", text: "Nothing needs attention" }],
      [0, { kind: "text", text: "No prices changed right now" }],
    ],
  );
  assert.ok(tiles.every((t) => t.badge === null));
});

test("running sales show when the next one ends", () => {
  const t = tile({ running: 2, nextEndsAt: "2026-12-12T10:00:00.000Z" });
  assert.equal(t.value, 2);
  assert.deepEqual(t.detail, { kind: "time", label: "Next ends", iso: "2026-12-12T10:00:00.000Z" });
});

test("sales only starting or ending have no end time to show", () => {
  assert.deepEqual(tile({ running: 1 }).detail, { kind: "text", text: "Starting or ending now" });
});

test("scheduled sales show the next start time", () => {
  const t = tile({ scheduled: 3, nextStartsAt: "2026-12-20T08:00:00.000Z" }, false, "scheduled");
  assert.equal(t.value, 3);
  assert.deepEqual(t.detail, { kind: "time", label: "Next starts", iso: "2026-12-20T08:00:00.000Z" });
});

test("a paused shop says scheduled sales are on hold instead of a start time", () => {
  const t = tile({ scheduled: 1, nextStartsAt: "2026-12-20T08:00:00.000Z" }, true, "scheduled");
  assert.deepEqual(t.detail, { kind: "text", text: "On hold while SaleAhead is paused" });
});

test("a paused shop with nothing scheduled still says nothing is scheduled", () => {
  assert.deepEqual(tile({}, true, "scheduled").detail, { kind: "text", text: "Nothing scheduled" });
});

test("sales needing attention link to the first one and carry a badge", () => {
  const t = tile({ attention: 2, firstAttention: { id: "s1", name: "Winter sale" } }, false, "attention");
  assert.equal(t.value, 2);
  assert.deepEqual(t.badge, { tone: "critical", text: "Action needed" });
  assert.deepEqual(t.detail, { kind: "link", text: "Review Winter sale", href: "/app/sales/s1" });
});

test("variants on sale now", () => {
  const t = tile({ variantsOnSale: 140 }, false, "variants");
  assert.equal(t.value, 140);
  assert.deepEqual(t.detail, { kind: "text", text: "Prices lowered by SaleAhead" });
});

test("plural picks the singular form only for exactly one", () => {
  assert.equal(plural(1, "sale", "sales"), "1 sale");
  assert.equal(plural(0, "sale", "sales"), "0 sales");
  assert.equal(plural(2, "sale", "sales"), "2 sales");
});
