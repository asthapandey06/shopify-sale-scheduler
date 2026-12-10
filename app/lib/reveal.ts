// Bringing an off-screen warning to the merchant's attention.
//
// The embedded app runs in an iframe that App Bridge sizes to its content, so the Shopify
// admin page scrolls, not the iframe, and scrollIntoView inside the app can do nothing.
// The toast is the part that always works: the admin draws it in the visible viewport.

export const REVIEW_WARNING_TOAST = "Check the warning at the top of the page before scheduling.";

export interface RevealTarget {
  scrollIntoView(options?: { behavior?: "smooth" | "auto"; block?: "center" | "start" }): void;
  focus(options?: { preventScroll?: boolean }): void;
}

export function revealWarning(el: RevealTarget | null, toast: (message: string) => void): void {
  toast(REVIEW_WARNING_TOAST);
  if (!el) return;
  try {
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    // Focus moves screen readers and keyboard users to the banner; the scroll above already ran.
    el.focus({ preventScroll: true });
  } catch {
    // Best effort only: the toast has already told the merchant where to look.
  }
}
