// @ts-check

const MESSAGE = "Discount codes can't be used with items that are on sale.";

/**
 * Rejects every code Shopify lets us reject while the cart holds a variant marked by a running sale. A code is
 * rejected for the whole cart; Shopify has no per-item rejection. Adds no discount of its own.
 *
 * @param {{
 *   cart: { lines: { merchandise: { noCodes?: { value: string } | null } }[] },
 *   enteredDiscountCodes: { code: string, rejectable: boolean }[],
 * }} input
 */
export function cartLinesDiscountsGenerateRun(input) {
  const onSale = input.cart.lines.some((line) => line.merchandise.noCodes?.value === "true");
  const codes = input.enteredDiscountCodes.filter((entry) => entry.rejectable).map((entry) => ({ code: entry.code }));
  if (!onSale || codes.length === 0) return { operations: [] };
  return { operations: [{ enteredDiscountCodesReject: { codes, message: MESSAGE } }] };
}
