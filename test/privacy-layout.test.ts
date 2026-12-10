import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression (QA C1): the first privacy table was wider than a 375 px screen.
// Tables sit in a horizontal scroll box and long words in cells may break.
test("privacy tables scroll sideways and wrap long words", () => {
  const source = readFileSync(new URL("../app/routes/privacy.tsx", import.meta.url), "utf8");
  assert.match(source, /scroll: \{ overflowX: "auto"/);
  assert.match(source, /overflowWrap: "anywhere"/);
  assert.match(source, /<div style=\{s\.scroll\}>\s*<table/);
});
