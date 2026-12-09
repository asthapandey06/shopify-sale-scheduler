import { DISCOUNT_TYPES, ROUNDING_MODES, type DiscountType, type Rounding } from "./pricing.ts";
import { currencyDecimals } from "./money.ts";

/**
 * Strict allow-list validation for everything the browser sends us.
 * Unknown fields are ignored, every field has a type, length and range limit.
 */

export const TARGET_TYPES = ["PRODUCTS", "COLLECTIONS"] as const;
export type TargetType = (typeof TARGET_TYPES)[number];

export interface SaleTarget {
  id: string;
  title: string;
}

export interface SaleInput {
  name: string;
  discountType: DiscountType;
  discountValue: string;
  rounding: Rounding;
  targetType: TargetType;
  targets: SaleTarget[];
  startsAt: Date;
  endsAt: Date;
  /** True unless the merchant switched discount codes on for this sale. */
  blockCodes: boolean;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: Record<string, string> };

export const LIMITS = {
  nameMax: 100,
  titleMax: 255,
  maxProducts: 250,
  maxCollections: 5,
  maxPercent: 90,
  maxFixedAmount: 1_000_000,
  maxDurationDays: 90,
  maxScheduleAheadDays: 365,
  /** Allow a "start now" submitted a little in the past (slow form, clock skew). */
  startGraceMs: 10 * 60 * 1000,
  minDurationMs: 5 * 60 * 1000,
} as const;

const GID_RE = {
  PRODUCTS: /^gid:\/\/shopify\/Product\/\d{1,20}$/,
  COLLECTIONS: /^gid:\/\/shopify\/Collection\/\d{1,20}$/,
} as const;

// Control characters (except tab) and bidi overrides are stripped from text.
function isUnsafeChar(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09) ||
    code === 0x7f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  let out = "";
  for (let i = 0; i < value.length; i++) {
    if (!isUnsafeChar(value.charCodeAt(i))) out += value[i];
  }
  return out.trim().slice(0, max);
}

function isOneOf<T extends string>(values: readonly T[], value: unknown): value is T {
  return typeof value === "string" && (values as readonly string[]).includes(value);
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.length > 40) return null;
  // Require an explicit timezone so the server never guesses the merchant's zone.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Drops leading zeros ("007" becomes "7", "00.5" becomes "0.5"). Only for text that already passed the check. */
export function normalizeDiscountValue(rawValue: string): string {
  return rawValue.replace(/^0+(?=\d)/, "");
}

/**
 * The message for an invalid discount value, or null when it is fine. `type` null (not chosen yet) only checks the
 * number's shape. `currencyCode` sets how many decimals a fixed amount may have (JPY 0, KWD 3, default 2); a percent
 * always allows 2. Shared by the server and the create form, so the form can't preview a value the server rejects.
 */
export function discountValueError(type: DiscountType | null, rawValue: string, currencyCode?: string | null): string | null {
  const decimals = type === "FIXED_AMOUNT" ? currencyDecimals(currencyCode) : 2;
  if (rawValue === "") return "Enter a number";
  if (rawValue.startsWith("-")) return "Enter a number above 0";
  if (rawValue.includes("%")) return "Enter the number only, without %";
  if (rawValue.includes(",")) return "Use a dot for decimals, like 12.5";
  if (/\s/.test(rawValue)) return "Remove the spaces from the number";
  if (rawValue.startsWith(".")) return "Start with a digit, like 0.5";
  if (/[a-z]/i.test(rawValue)) return "Enter a plain number, without letters";
  const match = /^\d{1,9}(?:\.(\d+))?$/.exec(rawValue);
  if (!match) return "Enter a number like 12 or 12.5";
  if ((match[1]?.length ?? 0) > decimals) {
    return decimals === 0 ? "Enter a whole number" : `Enter a number with up to ${decimals} decimal${decimals === 1 ? "" : "s"}`;
  }
  const n = Number(rawValue);
  if (type === "PERCENTAGE" && (n <= 0 || n > LIMITS.maxPercent)) {
    return `Enter a percentage above 0 and up to ${LIMITS.maxPercent}`;
  }
  if (type === "FIXED_AMOUNT" && n <= 0) return "Amount must be greater than 0";
  if (type === "FIXED_AMOUNT" && n > LIMITS.maxFixedAmount) return `Amount can be at most ${LIMITS.maxFixedAmount}`;
  return null;
}

/**
 * Validates a new sale. `startNow` in the body means "start immediately": the server's own clock is used, never the
 * browser's. `options.currencyCode` is the shop's currency (decimals allowed for a fixed amount).
 */
export function parseSaleInput(raw: unknown, now: Date, options: { currencyCode?: string | null } = {}): ValidationResult<SaleInput> {
  const errors: Record<string, string> = {};
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;

  const name = cleanText(body.name, LIMITS.nameMax);
  if (!name) errors.name = "Give the sale a name";

  const discountType = body.discountType;
  if (!isOneOf(DISCOUNT_TYPES, discountType)) errors.discountType = "Choose a discount type";

  const rounding = body.rounding ?? "NONE";
  if (!isOneOf(ROUNDING_MODES, rounding)) errors.rounding = "Choose a rounding option";

  const rawValue = typeof body.discountValue === "string" ? body.discountValue.trim() : String(body.discountValue ?? "");
  let discountValue = "";
  const valueError = discountValueError(isOneOf(DISCOUNT_TYPES, discountType) ? discountType : null, rawValue, options.currencyCode);
  if (valueError) errors.discountValue = valueError;
  else discountValue = normalizeDiscountValue(rawValue);

  const targetType = body.targetType;
  const targets: SaleTarget[] = [];
  if (!isOneOf(TARGET_TYPES, targetType)) {
    errors.targets = "Choose products or collections";
  } else {
    const list = Array.isArray(body.targets) ? body.targets : [];
    const max = targetType === "PRODUCTS" ? LIMITS.maxProducts : LIMITS.maxCollections;
    const seen = new Set<string>();
    for (const item of list.slice(0, max + 1)) {
      const entry = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
      const id = typeof entry.id === "string" ? entry.id : "";
      if (!GID_RE[targetType].test(id)) {
        errors.targets = "One of the selected items is invalid";
        break;
      }
      if (seen.has(id)) continue;
      seen.add(id);
      targets.push({ id, title: cleanText(entry.title, LIMITS.titleMax) || id });
    }
    if (!errors.targets) {
      if (targets.length === 0) errors.targets = "Select at least one item";
      else if (list.length > max) errors.targets = `Select at most ${max} ${targetType === "PRODUCTS" ? "products" : "collections"}`;
    }
  }

  const startNow = body.startNow === true;
  const startsAt = startNow ? now : parseDate(body.startsAt);
  const endsAt = parseDate(body.endsAt);
  if (!startsAt) errors.startsAt = "Enter a valid start date and time";
  if (!endsAt) errors.endsAt = "Enter a valid end date and time";
  if (startsAt && endsAt) {
    const nowMs = now.getTime();
    if (startsAt.getTime() < nowMs - LIMITS.startGraceMs) errors.startsAt = "Start time is in the past";
    else if (startsAt.getTime() > nowMs + LIMITS.maxScheduleAheadDays * 86_400_000) errors.startsAt = "Start must be within a year";
    const duration = endsAt.getTime() - startsAt.getTime();
    if (duration <= 0) errors.endsAt = "End must be after start";
    else if (duration < LIMITS.minDurationMs) errors.endsAt = "Sale must run for at least 5 minutes";
    else if (duration > LIMITS.maxDurationDays * 86_400_000) errors.endsAt = `Sale can run for at most ${LIMITS.maxDurationDays} days`;
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: {
      name,
      discountType: discountType as DiscountType,
      discountValue,
      rounding: rounding as Rounding,
      targetType: targetType as TargetType,
      targets,
      blockCodes: body.allowCodes !== true,
      // A start time slightly in the past means "start now".
      startsAt: startsAt!.getTime() < now.getTime() ? now : startsAt!,
      endsAt: endsAt!,
    },
  };
}

/** Reads a JSON body with a hard size cap. */
export async function readJsonBody(request: Request, maxBytes = 64 * 1024): Promise<unknown> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) throw new BodyTooLargeError();
  const text = await request.text();
  if (new TextEncoder().encode(text).length > maxBytes) throw new BodyTooLargeError();
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidBodyError();
  }
}

export class BodyTooLargeError extends Error {
  constructor() {
    super("Request body too large");
    this.name = "BodyTooLargeError";
  }
}

export class InvalidBodyError extends Error {
  constructor() {
    super("Request body is not valid JSON");
    this.name = "InvalidBodyError";
  }
}
