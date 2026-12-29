import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// Regression: the admin's back arrow on Create sale had no breadcrumb to follow, so it opened the
// app's root URL and showed the public landing page inside the admin instead of the Sales list.
for (const route of ["app.sales.new.tsx", "app.sales.$id.tsx"]) {
  test(`${route} sends the back arrow to the Sales list`, () => {
    const source = readFileSync(new URL(`../app/routes/${route}`, import.meta.url), "utf8");
    assert.match(source, /<s-link slot="breadcrumb-actions" href="\/app">\s*Sales\s*<\/s-link>/);
  });
}
