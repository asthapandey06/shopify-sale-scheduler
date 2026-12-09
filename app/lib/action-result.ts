/**
 * True when a sale-page action reported that the sale no longer exists. The page must not reload its data
 * then (the sale is gone, so the loader would answer 404 and show an error page); it should leave instead.
 */
export function saleWasDeleted(actionResult: unknown): boolean {
  return typeof actionResult === "object" && actionResult !== null && (actionResult as { deleted?: unknown }).deleted === true;
}
