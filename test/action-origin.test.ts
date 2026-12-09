import { test } from "node:test";
import assert from "node:assert/strict";
import config from "../react-router.config.ts";

// Regression: behind Cloud Run every action (delete, preview prices) answered 400 because React Router compared
// the browser's https origin with the server's http view of its own address.
test("the app's Cloud Run host is allowed to submit actions", () => {
  assert.ok(config.allowedActionOrigins.includes("**.run.app"));
});
