/**
 * "What shoppers will see": a variant that already has a higher compare-at price keeps it during a sale, so the
 * storefront shows a bigger discount than the merchant is giving. This previews sale prices and finds those variants
 * before a sale is scheduled. Read-only; it only informs the merchant.
 */
import { divRoundHalfUp, parseDecimal } from "./money.ts";
import { computeSalePrice, type DiscountType, type Rounding } from "./pricing.ts";
import type { AdminGateway, VariantPrice } from "./sale-types.ts";
import { reviewStacking, type DiscountReader, type StackingReview } from "./stacking.ts";
import type { TargetType } from "./validation.ts";

/** Bounds on the lookup, so scheduling stays quick for large selections. */
const CHECK_LIMIT = 250;
const PREVIEW_LIMIT = 50;
const LOOKUP_TIMEOUT_MS = 8_000;
const MAX_EXAMPLES = 3;

export interface DiscountTerms {
  discountType: DiscountType;
  discountValue: string;
  rounding: Rounding;
  currencyCode: string;
}

export interface ShownDiscount {
  productId: string;
  salePrice: string;
  compareAtPrice: string;
  /** Percent off the current price: what the merchant gives. */
  givenPercent: number;
  /** Percent off the compare-at price: what the storefront suggests. */
  shownPercent: number;
}

export interface ShopperReview {
  /** Variants that would get a sale price. */
  checked: number;
  /** Of those, how many would look more discounted than they are. */
  affected: number;
  /** The biggest differences first. */
  examples: ShownDiscount[];
}

function percentOff(from: bigint, to: bigint): number {
  return Number(divRoundHalfUp((from - to) * 100n, from));
}

/** One variant under these terms, or why its price would not change. */
function discountFor(variant: VariantPrice, terms: DiscountTerms): ({ ok: true } & ShownDiscount) | { ok: false; reason: string } {
  const result = computeSalePrice({ price: variant.price, compareAtPrice: variant.compareAtPrice, ...terms });
  if (!result.ok) return result;
  const price = parseDecimal(variant.price);
  const sale = parseDecimal(result.salePrice);
  const was = parseDecimal(result.compareAtPrice);
  if (price === null || sale === null || was === null) return { ok: false, reason: "Variant has an unreadable price" };
  return {
    ok: true,
    productId: variant.productId,
    salePrice: result.salePrice,
    compareAtPrice: result.compareAtPrice,
    givenPercent: percentOff(price, sale),
    shownPercent: percentOff(was, sale),
  };
}

export function reviewShownDiscounts(variants: VariantPrice[], terms: DiscountTerms): ShopperReview {
  let checked = 0;
  const bigger: ShownDiscount[] = [];
  for (const variant of variants) {
    const result = discountFor(variant, terms);
    if (!result.ok) continue; // skipped by the sale, so nothing changes for shoppers
    checked += 1;
    const { productId, salePrice, compareAtPrice, givenPercent, shownPercent } = result;
    if (shownPercent > givenPercent) bigger.push({ productId, salePrice, compareAtPrice, givenPercent, shownPercent });
  }
  bigger.sort((a, b) => b.shownPercent - b.givenPercent - (a.shownPercent - a.givenPercent));
  return { checked, affected: bigger.length, examples: bigger.slice(0, MAX_EXAMPLES) };
}

export interface ShopperCheckRequest {
  discountType: DiscountType;
  discountValue: string;
  rounding: Rounding;
  targetType: TargetType;
  targetIds: readonly string[];
}

export type ShopperCheck = ShopperReview & { currencyCode: string; partial: boolean };

export interface PreviewRow {
  variantId: string;
  productId: string;
  price: string;
  /** Null when the sale would leave this variant alone; `note` says why. */
  salePrice: string | null;
  wasPrice: string | null;
  givenPercent: number;
  shownPercent: number;
  note: string | null;
}

export interface PricePreview {
  rows: PreviewRow[];
  currencyCode: string;
  partial: boolean;
}

type Gateway = Pick<AdminGateway, "getShopCurrency" | "listTargetVariants">;

export interface LookupOptions {
  limit?: number;
  timeoutMs?: number;
  onError?: (error: unknown) => void;
  /** Variants in a running sale now: their current prices were set by that sale, so they say nothing here. */
  onSaleNow?: (variantIds: string[]) => Promise<Set<string>>;
}

interface Found {
  currencyCode: string;
  variants: VariantPrice[];
  busy: Set<string>;
  partial: boolean;
}

/** Runs a lookup. Returns null when it fails or takes too long. */
async function within<T>(options: LookupOptions, read: () => Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Price lookup timed out")), options.timeoutMs ?? LOOKUP_TIMEOUT_MS);
    });
    return await Promise.race([read(), timeout]);
  } catch (error) {
    options.onError?.(error);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Reads current prices. */
function lookUp(gateway: Gateway, request: ShopperCheckRequest, limit: number, options: LookupOptions): Promise<Found | null> {
  return within(options, async () => {
    const currencyCode = await gateway.getShopCurrency();
    const all = await gateway.listTargetVariants(request.targetType, [...request.targetIds], limit);
    const variants = all.slice(0, limit);
    const busy = (await options.onSaleNow?.(variants.map((v) => v.id))) ?? new Set<string>();
    return { currencyCode, variants, busy, partial: all.length > limit };
  });
}

/**
 * Reviews current prices. Returns null when they can't be read: the check is advice, so it must never stop a merchant
 * from scheduling.
 */
export async function checkShopperView(gateway: Gateway, request: ShopperCheckRequest, options: LookupOptions = {}): Promise<ShopperCheck | null> {
  return (await checkSale(gateway, null, request, options)).shopper;
}

export type StackingCheck = StackingReview & { currencyCode: string };

export interface SaleCheck {
  shopper: ShopperCheck | null;
  /** Null when not asked for, or when discounts can't be read. */
  stacking: StackingCheck | null;
  /** True when other discounts were to be checked but couldn't be read (too slow, or Shopify failed). */
  discountsUnchecked: boolean;
}

/** Both pre-scheduling checks from one price lookup. Either one failing leaves the other, and scheduling, untouched. */
export async function checkSale(
  gateway: Gateway,
  discounts: { reader: DiscountReader; startsAt: Date; endsAt: Date } | null,
  request: ShopperCheckRequest,
  options: LookupOptions = {},
): Promise<SaleCheck> {
  const found = await lookUp(gateway, request, options.limit ?? CHECK_LIMIT, options);
  if (!found) return { shopper: null, stacking: null, discountsUnchecked: discounts !== null };
  const { currencyCode, variants, busy, partial } = found;
  const free = variants.filter((v) => !busy.has(v.id));
  const terms = { ...request, currencyCode };
  const shopper = { ...reviewShownDiscounts(free, terms), currencyCode, partial };
  if (!discounts) return { shopper, stacking: null, discountsUnchecked: false };

  const { reader, startsAt, endsAt } = discounts;
  const review = await within(options, () => reviewStacking(reader, free, { ...terms, startsAt, endsAt }));
  return {
    shopper,
    stacking: review && { ...review, currencyCode, partial: review.partial || partial },
    discountsUnchecked: review === null,
  };
}

/** What each variant would cost during the sale, based on today's prices. Returns null when they can't be read. */
export async function previewPrices(gateway: Gateway, request: ShopperCheckRequest, options: LookupOptions = {}): Promise<PricePreview | null> {
  const found = await lookUp(gateway, request, options.limit ?? PREVIEW_LIMIT, options);
  if (!found) return null;
  const { currencyCode, variants, busy, partial } = found;
  const rows = variants.map((variant): PreviewRow => {
    const base = { variantId: variant.id, productId: variant.productId, price: variant.price };
    const unchanged = (note: string): PreviewRow => ({
      ...base,
      salePrice: null,
      wasPrice: null,
      givenPercent: 0,
      shownPercent: 0,
      note,
    });
    if (busy.has(variant.id)) return unchanged("In a running sale now");
    const result = discountFor(variant, { ...request, currencyCode });
    if (!result.ok) return unchanged(result.reason);
    const { salePrice, compareAtPrice: wasPrice, givenPercent, shownPercent } = result;
    return { ...base, salePrice, wasPrice, givenPercent, shownPercent, note: null };
  });
  return { rows, currencyCode, partial };
}
