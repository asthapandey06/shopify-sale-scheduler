/**
 * "Discounts will apply on top": a sale lowers the product price itself, so Shopify discount codes and automatic
 * discounts still come off that lower price. This finds those discounts before a sale is scheduled. Read-only; it only
 * informs the merchant. Buy X get Y, free shipping and app discounts are not checked.
 */
import { divRoundHalfUp, formatDecimal, currencyDecimals, parseDecimal } from "./money.ts";
import { computeSalePrice, type DiscountType, type Rounding } from "./pricing.ts";
import type { VariantPrice } from "./sale-types.ts";

const MAX_SHOWN = 5;
/** A Shopify percentage is a fraction (0.15 = 15% off); it is held as millionths so price math stays exact. */
const WHOLE = 1_000_000n;

export type DiscountValue = { type: "percentage"; fraction: number } | { type: "amount"; amount: string; eachItem: boolean };

/** `complete` is false when Shopify has more entries than were read. */
export type DiscountItems =
  | { type: "all" }
  | { type: "products"; productIds: string[]; variantIds: string[]; complete: boolean }
  | { type: "collections"; collectionIds: string[]; complete: boolean };

export interface StoreDiscount {
  id: string;
  /** The code a shopper types, or the title of an automatic discount. */
  label: string;
  automatic: boolean;
  startsAt: string;
  endsAt: string | null;
  value: DiscountValue;
}

export interface DiscountReader {
  /** Active and scheduled "amount off" discounts. */
  listDiscounts(): Promise<{ discounts: StoreDiscount[]; partial: boolean }>;
  discountItems(id: string): Promise<DiscountItems>;
  /** Collection ids of each product. */
  productCollections(productIds: string[]): Promise<Map<string, Set<string>>>;
}

export interface SaleTerms {
  discountType: DiscountType;
  discountValue: string;
  rounding: Rounding;
  currencyCode: string;
  startsAt: Date;
  endsAt: Date;
}

export interface StackedDiscount {
  label: string;
  automatic: boolean;
  value: DiscountValue;
  /** How many of the checked variants it applies to. */
  variants: number;
  /** One affected variant. `finalPrice` is null when the discount is shared across the order. */
  example: { productId: string; price: string; salePrice: string; finalPrice: string | null; salePercent: number; totalPercent: number | null };
}

export interface StackingReview {
  discounts: StackedDiscount[];
  /** How many more were found than are listed. */
  more: number;
  /** True when not every discount or discounted item could be read. */
  partial: boolean;
}

interface Candidate {
  variant: VariantPrice;
  price: bigint;
  sale: bigint;
  salePrice: string;
}

function percentOff(from: bigint, to: bigint): number {
  return Number(divRoundHalfUp((from - to) * 100n, from));
}

function priceAfter(sale: bigint, value: DiscountValue): bigint | null {
  if (value.type === "percentage") {
    const off = BigInt(Math.round(Math.min(1, Math.max(0, value.fraction)) * Number(WHOLE)));
    return divRoundHalfUp(sale * (WHOLE - off), WHOLE);
  }
  if (!value.eachItem) return null;
  const amount = parseDecimal(value.amount);
  if (amount === null) return null;
  return amount >= sale ? 0n : sale - amount;
}

/** True when the discount can be used at some point while the sale runs. */
export function overlapsSale(discount: Pick<StoreDiscount, "startsAt" | "endsAt">, sale: Pick<SaleTerms, "startsAt" | "endsAt">): boolean {
  const starts = Date.parse(discount.startsAt);
  const ends = discount.endsAt === null ? Number.POSITIVE_INFINITY : Date.parse(discount.endsAt);
  return starts < sale.endsAt.getTime() && ends > sale.startsAt.getTime();
}

/**
 * Splits the found discounts for the warning. When the sale rejects discount codes, codes are listed apart from
 * automatic discounts: the codes will be turned away at checkout (unless Shopify doesn't let an app reject them),
 * while automatic discounts still apply on top.
 */
export function groupStacked(discounts: StackedDiscount[], blockCodes: boolean): { apply: StackedDiscount[]; rejected: StackedDiscount[] } {
  if (!blockCodes) return { apply: discounts, rejected: [] };
  return { apply: discounts.filter((d) => d.automatic), rejected: discounts.filter((d) => !d.automatic) };
}

export async function reviewStacking(reader: DiscountReader, variants: VariantPrice[], terms: SaleTerms): Promise<StackingReview> {
  const candidates: Candidate[] = [];
  for (const variant of variants) {
    const result = computeSalePrice({ price: variant.price, compareAtPrice: variant.compareAtPrice, ...terms });
    if (!result.ok) continue; // not part of the sale
    const price = parseDecimal(variant.price);
    const sale = parseDecimal(result.salePrice);
    if (price !== null && sale !== null) candidates.push({ variant, price, sale, salePrice: result.salePrice });
  }
  if (candidates.length === 0) return { discounts: [], more: 0, partial: false };

  const listed = await reader.listDiscounts();
  let partial = listed.partial;
  let collections: Map<string, Set<string>> | undefined;
  const found: StackedDiscount[] = [];

  for (const discount of listed.discounts) {
    if (!overlapsSale(discount, terms)) continue;
    const items = await reader.discountItems(discount.id);
    let matches = candidates;
    if (items.type === "products") {
      const products = new Set(items.productIds);
      const ids = new Set(items.variantIds);
      matches = candidates.filter((c) => products.has(c.variant.productId) || ids.has(c.variant.id));
    } else if (items.type === "collections") {
      collections ??= await reader.productCollections([...new Set(candidates.map((c) => c.variant.productId))]);
      const wanted = new Set(items.collectionIds);
      matches = candidates.filter((c) => [...(collections?.get(c.variant.productId) ?? [])].some((id) => wanted.has(id)));
    }
    if (items.type !== "all" && !items.complete) partial = true;
    if (matches.length === 0) continue;

    const { variant, price, sale, salePrice } = matches[0];
    const final = priceAfter(sale, discount.value);
    const decimals = currencyDecimals(terms.currencyCode);
    found.push({
      label: discount.label,
      automatic: discount.automatic,
      value: discount.value,
      variants: matches.length,
      example: {
        productId: variant.productId,
        price: variant.price,
        salePrice,
        finalPrice: final === null ? null : formatDecimal(final, decimals),
        salePercent: percentOff(price, sale),
        totalPercent: final === null ? null : percentOff(price, final),
      },
    });
  }

  // Automatic discounts first (shoppers need no code), then the deepest total.
  found.sort((a, b) => Number(b.automatic) - Number(a.automatic) || (b.example.totalPercent ?? 0) - (a.example.totalPercent ?? 0));
  return { discounts: found.slice(0, MAX_SHOWN), more: Math.max(0, found.length - MAX_SHOWN), partial };
}
