import { test } from "node:test";
import assert from "node:assert/strict";
import { REVIEW_WARNING_TOAST, revealWarning } from "../app/lib/reveal.ts";

function fakeElement() {
  const calls: string[] = [];
  return {
    calls,
    scrollIntoView: () => calls.push("scroll"),
    focus: (options?: { preventScroll?: boolean }) => calls.push(`focus:${options?.preventScroll === true}`),
  };
}

// Regression (QA N1): inside the admin iframe scrollIntoView can do nothing, so pressing
// Schedule sale with the warning off screen looked like a dead button. A toast always shows.
test("a review warning always shows a toast, even when the banner is missing", () => {
  const toasts: string[] = [];
  revealWarning(null, (message) => toasts.push(message));
  assert.deepEqual(toasts, [REVIEW_WARNING_TOAST]);
});

test("a review warning scrolls to the banner and focuses it", () => {
  const toasts: string[] = [];
  const el = fakeElement();
  revealWarning(el, (message) => toasts.push(message));
  assert.deepEqual(toasts, [REVIEW_WARNING_TOAST]);
  assert.deepEqual(el.calls, ["scroll", "focus:true"]);
});

test("the toast still shows when scrolling throws", () => {
  const toasts: string[] = [];
  const el = {
    scrollIntoView: () => {
      throw new Error("not supported");
    },
    focus: () => {},
  };
  revealWarning(el, (message) => toasts.push(message));
  assert.deepEqual(toasts, [REVIEW_WARNING_TOAST]);
});
