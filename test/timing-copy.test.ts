import { test } from "node:test";
import assert from "node:assert/strict";
import { endMessage, restoreMessage, startDelayNote } from "../app/lib/timing-copy.ts";

// Regression (QA N2/B12): live, "End sale now" finished about 4 minutes later while the copy said
// "about a minute". With the external tick, the copy must not promise a time the cron can't keep.
test("with the external tick, start, end and restore say it takes a few minutes", () => {
  for (const text of [startDelayNote(false), endMessage(false), restoreMessage(false)]) {
    assert.match(text!, /within a few minutes/);
    assert.doesNotMatch(text!, /about a minute|up to a minute/);
  }
});

test("with the in-process scheduler, no delay note is shown", () => {
  assert.equal(startDelayNote(true), null);
  assert.equal(endMessage(true), "Ending sale and restoring prices");
  assert.equal(restoreMessage(true), "Restoring original prices");
});
