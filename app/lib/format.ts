/**
 * Formats an amount as money. Without a currency code (a sale that has not been snapshotted yet) the number is
 * still shown with separators and two decimals, e.g. 5000 -> "5,000.00".
 */
export function formatMoney(amount: string, currencyCode: string | null): string {
  const n = Number(amount);
  if (amount.trim() === "" || !Number.isFinite(n)) return amount;
  if (!currencyCode) return new Intl.NumberFormat(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: currencyCode }).format(n);
  } catch {
    return `${amount} ${currencyCode}`;
  }
}

/** A percent with up to 2 decimals and no trailing zeros: 12.5 -> "12.5", 15.000000000000002 -> "15". */
export function formatPercent(percent: number): string {
  return Number(percent.toFixed(2)).toString();
}

export function describeDiscount(discountType: string, discountValue: string, currencyCode: string | null): string {
  return discountType === "PERCENTAGE" ? `${discountValue}% off` : `${formatMoney(discountValue, currencyCode)} off`;
}

/** The longest sale name the sales table shows in full; longer names end in "…" (the full name is in a tooltip). */
export const TABLE_NAME_MAX = 40;

/** Cuts a name to at most `max` characters, ending in "…" when cut. Counts code points so emoji are not split. */
export function shortenName(name: string, max = TABLE_NAME_MAX): string {
  const chars = Array.from(name);
  if (chars.length <= max) return name;
  return chars.slice(0, max - 1).join("").trimEnd() + "…";
}
