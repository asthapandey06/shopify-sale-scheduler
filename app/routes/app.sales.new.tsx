import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { data, useActionData, useFetcher, useLoaderData, useNavigation, useSubmit } from "react-router";
import { SaveBar, useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import { computeSalePrice, fixedDiscountExceedsPrice, type DiscountType, type Rounding } from "../lib/pricing";
import { addLocalDays, defaultEndFor, toLocalInput } from "../lib/local-datetime";
import { parseDecimal } from "../lib/money";
import { logger } from "../lib/logger";
import { checkSale, previewPrices } from "../lib/shopper-view";
import { groupStacked, type StackedDiscount } from "../lib/stacking";
import { revealWarning } from "../lib/reveal";
import { startDelayNote } from "../lib/timing-copy";
import { createDiscountReader } from "../services/discount-reader.server";
import { ensureCodeBlockDiscount } from "../services/code-block.server";
import { LIMITS, discountValueError, parseSaleInput, readJsonBody, type TargetType } from "../lib/validation";
import { createSale, enforceRateLimit } from "../services/sales.server";
import { checkPlan } from "../services/plan-check.server";
import { toErrorResponse, type ActionFailure } from "../services/http.server";
import { kickScheduler } from "../services/scheduler.server";
import { config } from "../config.server";
import { createShopifyGateway, fetchShopCurrency, fetchVariantNames } from "../services/shopify-gateway.server";
import { createPrismaSaleRepo } from "../services/sale-repo.server";
import { ROUNDING_LABEL, formatMoney, formatPercent, subscribeNever } from "../components/ui";

async function requirePlan(request: Request, options: { fresh?: boolean } = {}) {
  const context = await authenticate.admin(request);
  if (!(await checkPlan(context.billing, context.session.shop, options)).hasActivePayment) throw context.redirect("/app/billing");
  return context;
}

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { admin, session } = await requirePlan(request);
  // null when the lookup fails: the page says so, instead of showing prices in a currency it guessed.
  // `startNote`: with the background timer off, a later worker run starts the sale, so a start isn't instant.
  return { currencyCode: await fetchShopCurrency(admin, session.shop), startNote: startDelayNote(config.schedulerEnabled) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  try {
    const { admin, session, redirect } = await requirePlan(request, { fresh: true });
    enforceRateLimit(session.shop);

    const body = await readJsonBody(request);
    // Decides how many decimals a fixed amount may have; null (lookup failed) means the usual 2.
    const currencyCode = await fetchShopCurrency(admin, session.shop);

    // "Preview prices": read-only, and available before the sale has a name or times.
    if ((body as { intent?: unknown }).intent === "preview") {
      const now = Date.now();
      const draft = parseSaleInput(
        { ...(body as object), name: "Preview", startsAt: new Date(now).toISOString(), endsAt: new Date(now + 86_400_000).toISOString() },
        new Date(now),
        { currencyCode },
      );
      if (!draft.ok) {
        return data<ActionFailure>({ ok: false, message: Object.values(draft.errors)[0], errors: draft.errors }, { status: 422 });
      }
      const { discountType, discountValue, rounding, targetType, targets } = draft.value;
      const targetIds = targets.map((t) => t.id);
      const preview = await previewPrices(
        createShopifyGateway(admin, session.shop),
        { discountType, discountValue, rounding, targetType, targetIds },
        {
          onSaleNow: (ids) => createPrismaSaleRepo().findBusyVariants(session.shop, "", ids),
          onError: (error) => logger.warn("Price preview failed", { shop: session.shop, error: error as Error }),
        },
      );
      if (!preview) return data<ActionFailure>({ ok: false, message: "Couldn't load prices. Try again." }, { status: 502 });
      const names = await fetchVariantNames(admin, session.shop, preview.rows.map((r) => r.variantId));
      return data({
        ok: true as const,
        preview: { ...preview, rows: preview.rows.map((r) => ({ ...r, name: names.get(r.variantId) ?? null })) },
        previewed: reviewKey({ discountType, discountValue, rounding, targetType, targetIds }),
      });
    }

    const parsed = parseSaleInput(body, new Date(), { currencyCode });
    if (!parsed.ok) {
      return data<ActionFailure>({ ok: false, message: "Please fix the highlighted fields.", errors: parsed.errors }, { status: 422 });
    }

    // Warn once if shoppers would see a bigger discount than chosen, or other discounts would apply on top.
    // "Schedule anyway" sends the flag.
    if ((body as { confirmWarnings?: unknown }).confirmWarnings !== true) {
      const { discountType, discountValue, rounding, targetType, targets, startsAt, endsAt } = parsed.value;
      const targetIds = targets.map((t) => t.id);
      const { shopper, stacking, discountsUnchecked } = await checkSale(
        createShopifyGateway(admin, session.shop),
        { reader: createDiscountReader(admin, session.shop), startsAt, endsAt },
        { discountType, discountValue, rounding, targetType, targetIds },
        {
          onSaleNow: (ids) => createPrismaSaleRepo().findBusyVariants(session.shop, "", ids),
          onError: (error) => logger.warn("Pre-sale check skipped", { shop: session.shop, error: error as Error }),
        },
      );
      const review = {
        shopper: shopper && shopper.affected > 0 ? shopper : null,
        stacking: stacking && stacking.discounts.length > 0 ? stacking : null,
        discountsUnchecked,
      };
      if (review.shopper || review.stacking || review.discountsUnchecked) {
        return data({ ok: true as const, review, reviewed: reviewKey({ discountType, discountValue, rounding, targetType, targetIds }) });
      }
    }

    // Set up before saving the sale, so a sale is never promised "no codes" without the means to do it.
    if (parsed.value.blockCodes) {
      try {
        await ensureCodeBlockDiscount(admin, session.shop);
      } catch (error) {
        logger.error("Code blocking setup failed", { shop: session.shop, error: error as Error });
        return data<ActionFailure>(
          { ok: false, message: "Couldn't set up discount code blocking. Try again, or allow discount codes for this sale." },
          { status: 502 },
        );
      }
    }

    const id = await createSale(session.shop, parsed.value);
    if (parsed.value.startsAt.getTime() <= Date.now() + 60_000) kickScheduler();
    return redirect(`/app/sales/${id}`);
  } catch (error) {
    return toErrorResponse(error, { route: "sales.new" });
  }
};

/** Identifies what a warning was about, so it disappears as soon as the merchant changes any of it. */
function reviewKey(input: { discountType: string; discountValue: string; rounding: string; targetType: string; targetIds: string[] }): string {
  return JSON.stringify([input.discountType, input.discountValue, input.rounding, input.targetType, [...input.targetIds].sort()]);
}

type Picked = {
  id: string;
  title: string;
  /** Lowest variant price from the picker (products only); used for the "discount too large" warning. */
  minPrice?: string;
  /** Product count of a collection, when the picker reports it. */
  productsCount?: number;
};

function collectionProductCount(resource: unknown): number | undefined {
  const raw = (resource as { productsCount?: number | { count?: number } }).productsCount;
  const count = typeof raw === "number" ? raw : raw?.count;
  return typeof count === "number" ? count : undefined;
}

function lowestVariantPrice(resource: unknown): string | undefined {
  const variants = (resource as { variants?: { price?: string }[] }).variants;
  const prices = (variants ?? []).map((v) => v.price).filter((p): p is string => typeof p === "string");
  const parsed = prices.flatMap((p) => {
    const n = parseDecimal(p);
    return n === null ? [] : [{ p, n }];
  });
  return parsed.length > 0 ? parsed.reduce((a, b) => (b.n < a.n ? b : a)).p : undefined;
}

/** One line of the "applies on top" warning. */
function stackedText(discount: StackedDiscount, product: string, currencyCode: string): string {
  const { value, example, automatic, label } = discount;
  const name = automatic ? `Automatic discount “${label}”` : `Code ${label}`;
  const off =
    value.type === "percentage"
      ? `${formatPercent(value.fraction * 100)}% off`
      : `${formatMoney(value.amount, currencyCode)} off${value.eachItem ? " each item" : " the order"}`;
  if (example.finalPrice === null) return `${name}: takes ${off}, on top of the sale.`;
  return (
    `${name}: takes another ${off}. ${product} goes ${formatMoney(example.price, currencyCode)} → ` +
    `${formatMoney(example.salePrice, currencyCode)} (sale, ${example.salePercent}% off) → ` +
    `${formatMoney(example.finalPrice, currencyCode)} (${example.totalPercent}% off in total).`
  );
}

const DEFAULT_DAYS = 2;

type DefaultTimes = { startsAt: string; endsAt: string };

const NO_DEFAULT_TIMES: DefaultTimes = { startsAt: "", endsAt: "" };
let cachedDefaultTimes: DefaultTimes = NO_DEFAULT_TIMES;

/** Next full hour to two days later, in the browser's time zone. Same object until the hour changes. */
function getDefaultTimes(): DefaultTimes {
  const start = new Date();
  start.setMinutes(0, 0, 0);
  start.setHours(start.getHours() + 1);
  const startsAt = toLocalInput(start);
  if (cachedDefaultTimes.startsAt !== startsAt) {
    cachedDefaultTimes = { startsAt, endsAt: toLocalInput(addLocalDays(start, DEFAULT_DAYS)) };
  }
  return cachedDefaultTimes;
}

function localInputToIso(value: string): string | null {
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

const inputStyle = {
  font: "inherit",
  padding: "6px 8px",
  borderRadius: 8,
  border: "1px solid var(--s-color-border, #c9cccf)",
  width: "100%",
  boxSizing: "border-box" as const,
};
const inputErrorStyle = { ...inputStyle, border: "1px solid var(--s-color-border-critical, #e51c00)" };

export default function NewSale() {
  const { currencyCode, startNote } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const errors: Record<string, string> = (actionData && "errors" in actionData && actionData.errors) || {};
  const submit = useSubmit();
  const navigation = useNavigation();
  const shopify = useAppBridge();
  const submitting = navigation.state === "submitting";

  const [name, setName] = useState("");
  const [discountType, setDiscountType] = useState<DiscountType>("PERCENTAGE");
  const [discountValue, setDiscountValue] = useState("20");
  const [rounding, setRounding] = useState<Rounding>("NONE");
  const [targetType, setTargetType] = useState<TargetType>("PRODUCTS");
  const [targets, setTargets] = useState<Picked[]>([]);
  const [startNow, setStartNow] = useState(false);
  const [allowCodes, setAllowCodes] = useState(false);
  // Defaults depend on the browser's clock and time zone, so they are empty on the server
  // and filled in after hydration. null means the merchant hasn't edited the field yet.
  const defaults = useSyncExternalStore(subscribeNever, getDefaultTimes, () => NO_DEFAULT_TIMES);
  const [startsAtInput, setStartsAt] = useState<string | null>(null);
  const [endsAtInput, setEndsAt] = useState<string | null>(null);
  const startsAt = startsAtInput ?? defaults.startsAt;
  // Until the merchant sets an end, it follows the start (same time of day, two days later).
  const endsAt = endsAtInput ?? (startsAtInput !== null ? (defaultEndFor(startsAtInput, DEFAULT_DAYS) ?? defaults.endsAt) : defaults.endsAt);

  // Server errors disappear once the merchant touches the field again, until the next failed submit.
  const [edited, setEdited] = useState<Record<string, unknown>>({});
  const touch = (field: string) => setEdited((current) => ({ ...current, [field]: actionData ?? null }));
  const errorFor = (field: string): string | undefined => (actionData && edited[field] === actionData ? undefined : errors[field]);

  // The default start is "the next full hour": keep it current while the form stays open and is untouched.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (startsAtInput !== null || startNow) return;
    const timer = setInterval(() => setTick((n) => n + 1), 30_000);
    return () => clearInterval(timer);
  }, [startsAtInput, startNow]);

  const trimmedValue = discountValue.trim();
  const valueError = trimmedValue === "" ? null : discountValueError(discountType, trimmedValue, currencyCode);

  const example = useMemo(() => {
    if (currencyCode === null || trimmedValue === "" || discountValueError(discountType, trimmedValue, currencyCode)) return null;
    const result = computeSalePrice({
      price: "100.00",
      compareAtPrice: null,
      discountType,
      discountValue: trimmedValue,
      rounding,
      currencyCode,
    });
    return result.ok ? `${formatMoney("100.00", currencyCode)} → ${formatMoney(result.salePrice, currencyCode)}` : null;
  }, [discountType, trimmedValue, rounding, currencyCode]);

  // Variants priced at or below a fixed discount are skipped at start; tell the merchant now.
  const tooCheap = useMemo(
    () => targets.filter((t) => t.minPrice !== undefined && fixedDiscountExceedsPrice(discountType, discountValue, t.minPrice)),
    [targets, discountType, discountValue],
  );

  const pick = async () => {
    const selected = await shopify.resourcePicker({
      type: targetType === "PRODUCTS" ? "product" : "collection",
      multiple: targetType === "PRODUCTS" ? LIMITS.maxProducts : LIMITS.maxCollections,
      selectionIds: targets.map((t) => ({ id: t.id })),
      ...(targetType === "PRODUCTS" ? { filter: { variants: false } } : {}),
    });
    if (selected) {
      touch("targets");
      setTargets(
        selected.map((r) => ({
          id: r.id,
          title: (r as { title?: string }).title ?? r.id,
          ...(targetType === "PRODUCTS" ? { minPrice: lowestVariantPrice(r) } : { productsCount: collectionProductCount(r) }),
        })),
      );
    }
  };

  const dirty =
    name.trim() !== "" ||
    targets.length > 0 ||
    discountType !== "PERCENTAGE" ||
    targetType !== "PRODUCTS" ||
    discountValue !== "20" ||
    rounding !== "NONE" ||
    startNow ||
    allowCodes ||
    startsAtInput !== null ||
    endsAtInput !== null;

  const discard = () => {
    setName("");
    setDiscountType("PERCENTAGE");
    setDiscountValue("20");
    setRounding("NONE");
    setTargetType("PRODUCTS");
    setTargets([]);
    setStartNow(false);
    setAllowCodes(false);
    setStartsAt(null);
    setEndsAt(null);
    setEdited({});
  };

  const currentKey = reviewKey({
    discountType,
    discountValue: discountValue.trim(),
    rounding,
    targetType,
    targetIds: targets.map((t) => t.id),
  });
  const [dismissed, setDismissed] = useState<unknown>(null);
  const warning =
    actionData && "review" in actionData && actionData.reviewed === currentKey && dismissed !== actionData ? actionData.review : null;

  // A fetcher, so previewing never touches the save bar or the submit state.
  const previewer = useFetcher<typeof action>();
  const previewing = previewer.state !== "idle";
  const previewData = previewer.data;
  const preview = previewData && "preview" in previewData && previewData.previewed === currentKey ? previewData.preview : null;
  const previewError = !previewing && previewData && !previewData.ok ? previewData.message : null;
  const onPreview = () => {
    if (previewing || valueError) return;
    previewer.submit(
      {
        intent: "preview",
        discountType,
        discountValue: discountValue.trim(),
        rounding,
        targetType,
        targets: targets.map(({ id, title }) => ({ id, title })),
      },
      { method: "post", encType: "application/json" },
    );
  };

  const onSubmit = (confirmWarnings = false) => {
    // The save bar button calls this too: ignore double clicks and values the form already flags.
    if (submitting || valueError) return;
    submit(
      {
        name,
        discountType,
        discountValue: discountValue.trim(),
        rounding,
        targetType,
        targets: targets.map(({ id, title }) => ({ id, title })),
        startNow,
        // Ignored by the server when startNow is set: it uses its own clock.
        startsAt: startNow ? new Date().toISOString() : localInputToIso(startsAt),
        endsAt: localInputToIso(endsAt),
        allowCodes,
        confirmWarnings,
      },
      { method: "post", encType: "application/json" },
    );
  };

  useEffect(() => {
    if (!actionData || actionData.ok) return;
    shopify.toast.show(actionData.message, { isError: true });
    // The toast is easy to miss when the broken field is off screen: bring the first one into view.
    if ("errors" in actionData) {
      requestAnimationFrame(() =>
        document.querySelector('[data-has-error="true"]')?.scrollIntoView({ behavior: "smooth", block: "center" }),
      );
    }
  }, [actionData, shopify]);

  // The banner sits above the fold while the button stays in the title bar, so pressing
  // Schedule sale could look like nothing happened: toast, then scroll to and focus the banner.
  useEffect(() => {
    if (!actionData || !("review" in actionData)) return;
    requestAnimationFrame(() =>
      revealWarning(document.querySelector<HTMLElement>("[data-shopper-warning]"), (message) => shopify.toast.show(message)),
    );
  }, [actionData, shopify]);

  return (
    <s-page heading="Create sale">
      <s-link slot="breadcrumb-actions" href="/app">
        Sales
      </s-link>

      <s-button slot="primary-action" variant="primary" onClick={() => onSubmit()} loading={submitting || undefined}>
        Schedule sale
      </s-button>

      {/* Contextual save bar: signals unsaved input and asks before the merchant navigates away. */}
      <SaveBar id="new-sale-save-bar" open={dirty && !submitting} discardConfirmation>
        <button {...{ variant: "primary" }} onClick={() => onSubmit()}>
          Schedule sale
        </button>
        <button onClick={discard}>Discard</button>
      </SaveBar>

      {warning && (
        <s-banner tone="warning" heading="Check this sale before scheduling" data-shopper-warning="true" {...{ tabIndex: -1 }}>
          <s-stack gap="base">
            {warning.stacking && (
              <>
                {(() => {
                  const stacking = warning.stacking!;
                  const { apply, rejected } = groupStacked(stacking.discounts, !allowCodes);
                  const productOf = (d: StackedDiscount) => targets.find((t) => t.id === d.example.productId)?.title ?? "A product";
                  return (
                    <>
                      {apply.length > 0 && (
                        <>
                          <s-heading>
                            {allowCodes ? "Other discounts will apply on top of the sale prices" : "Automatic discounts will still apply on top of the sale prices"}
                          </s-heading>
                          <s-unordered-list>
                            {apply.map((discount, index) => (
                              <s-list-item key={index}>{stackedText(discount, productOf(discount), stacking.currencyCode)}</s-list-item>
                            ))}
                          </s-unordered-list>
                        </>
                      )}
                      {rejected.length > 0 && (
                        <>
                          <s-heading>Discount codes will be rejected at checkout</s-heading>
                          <s-paragraph>
                            This sale rejects discount codes, so these shouldn&apos;t apply: {rejected.map((d) => d.label).join(", ")}. A
                            code Shopify doesn&apos;t let apps reject would still work.
                          </s-paragraph>
                        </>
                      )}
                      {stacking.more > 0 && <s-paragraph>…and {stacking.more} more discounts.</s-paragraph>}
                    </>
                  );
                })()}
                <s-paragraph>
                  Minimum purchase or customer limits on a discount may narrow who gets it. Buy X get Y, free shipping and
                  app discounts aren&apos;t checked.
                  {warning.stacking.partial ? " Only some discounts or products could be checked." : ""} To avoid this, change
                  or end the discount in Shopify.
                </s-paragraph>
              </>
            )}
            {warning.discountsUnchecked && (
              <s-paragraph>
                We couldn&apos;t check your other discounts this time, so we can&apos;t say whether any would apply on top of this
                sale. You can still schedule it.
              </s-paragraph>
            )}
            {warning.shopper && (
              <>
                <s-heading>Shoppers will see a bigger discount than you chose</s-heading>
                <s-paragraph>
                  {warning.shopper.affected} of {warning.shopper.checked} {warning.shopper.checked === 1 ? "variant" : "variants"}{" "}
                  checked {warning.shopper.affected === 1 ? "already has" : "already have"} a higher compare-at (“was”) price,
                  which stays during the sale.
                  {warning.shopper.partial ? " Only part of your selection was checked." : ""}
                </s-paragraph>
                <s-unordered-list>
                  {warning.shopper.examples.map((example, index) => (
                    <s-list-item key={index}>
                      {targets.find((t) => t.id === example.productId)?.title ?? "A product"}: you give {example.givenPercent}% off,
                      shoppers see {example.shownPercent}% off ({formatMoney(example.salePrice, warning.shopper!.currencyCode)}, was{" "}
                      {formatMoney(example.compareAtPrice, warning.shopper!.currencyCode)})
                    </s-list-item>
                  ))}
                </s-unordered-list>
                <s-paragraph>To avoid this, correct the compare-at price on the product in Shopify.</s-paragraph>
              </>
            )}
            <s-stack direction="inline" gap="base">
              <s-button variant="primary" onClick={() => onSubmit(true)} loading={submitting || undefined}>
                Schedule anyway
              </s-button>
              <s-button onClick={() => setDismissed(actionData)}>Go back and edit</s-button>
            </s-stack>
          </s-stack>
        </s-banner>
      )}

      <s-section heading="Details">
        <s-stack gap="base">
          <s-text-field
            label="Sale name"
            details="Only you see this, e.g. “Black Friday 2026”."
            value={name}
            maxLength={100}
            error={errorFor("name")}
            data-has-error={errorFor("name") ? "true" : undefined}
            onChange={(e) => {
              touch("name");
              setName(e.currentTarget.value);
            }}
          ></s-text-field>

          <s-select
            label="Discount type"
            value={discountType}
            error={errorFor("discountType")}
            data-has-error={errorFor("discountType") ? "true" : undefined}
            onChange={(e) => {
              touch("discountType");
              setDiscountType(e.currentTarget.value as DiscountType);
            }}
          >
            <s-option value="PERCENTAGE">Percentage off</s-option>
            <s-option value="FIXED_AMOUNT">Fixed amount off</s-option>
          </s-select>

          {currencyCode === null && (
            <s-banner tone="warning" heading="Couldn't load your store's currency">
              <s-paragraph>Prices are shown without a currency, and example prices are hidden. Reload the page to try again.</s-paragraph>
            </s-banner>
          )}

          <s-text-field
            label={discountType === "PERCENTAGE" ? "Percent off" : currencyCode ? `Amount off (${currencyCode})` : "Amount off"}
            value={discountValue}
            error={valueError ?? errorFor("discountValue")}
            data-has-error={valueError ?? errorFor("discountValue") ? "true" : undefined}
            details={discountType === "PERCENTAGE" ? `Up to ${LIMITS.maxPercent}%.` : "Taken off each variant's price."}
            onChange={(e) => {
              touch("discountValue");
              setDiscountValue(e.currentTarget.value);
            }}
          ></s-text-field>

          <s-select
            label="Price rounding"
            value={rounding}
            error={errorFor("rounding")}
            data-has-error={errorFor("rounding") ? "true" : undefined}
            onChange={(e) => {
              touch("rounding");
              setRounding(e.currentTarget.value as Rounding);
            }}
          >
            {Object.entries(ROUNDING_LABEL).map(([value, label]) => (
              <s-option key={value} value={value}>
                {label}
              </s-option>
            ))}
          </s-select>

          {example && <s-text color="subdued">Example: {example}</s-text>}
        </s-stack>
      </s-section>

      <s-section heading="Applies to">
        <s-stack gap="base">
          <s-select
            label="Choose"
            value={targetType}
            onChange={(e) => {
              setTargetType(e.currentTarget.value as TargetType);
              setTargets([]);
            }}
          >
            <s-option value="PRODUCTS">Specific products</s-option>
            <s-option value="COLLECTIONS">Collections</s-option>
          </s-select>

          <s-button onClick={pick}>
            {targets.length > 0 ? "Change selection" : targetType === "PRODUCTS" ? "Select products" : "Select collections"}
          </s-button>

          {errorFor("targets") && (
            <s-text tone="critical" data-has-error="true">
              {errorFor("targets")}
            </s-text>
          )}

          {targets.length > 0 && (
            <s-unordered-list>
              {targets.slice(0, 10).map((t) => (
                <s-list-item key={t.id}>
                  {t.title}
                  {t.productsCount !== undefined ? ` (${t.productsCount} ${t.productsCount === 1 ? "product" : "products"})` : ""}
                </s-list-item>
              ))}
              {targets.length > 10 && <s-list-item>…and {targets.length - 10} more</s-list-item>}
            </s-unordered-list>
          )}
          {tooCheap.length > 0 && (
            <s-banner tone="warning" heading="Discount is larger than some prices">
              <s-paragraph>
                {discountValue.trim()}{currencyCode ? ` ${currencyCode}` : ""} off is at least the price of{" "}
                {tooCheap
                  .slice(0, 3)
                  .map((t) => t.title)
                  .join(", ")}
                {tooCheap.length > 3 ? ` and ${tooCheap.length - 3} more` : ""}. Those variants will be skipped, and
                their prices won&apos;t change.
              </s-paragraph>
            </s-banner>
          )}
          <s-text color="subdued">
            Every variant gets the discount. Variants already in another running sale are skipped
            {targetType === "COLLECTIONS" ? ", and draft or archived products in a collection are left out." : "."}
          </s-text>
        </s-stack>
      </s-section>

      <s-section heading="Discount codes">
        <s-stack gap="base">
          <s-switch
            label="Allow discount codes on sale products"
            checked={allowCodes || undefined}
            onChange={(e) => {
              setDismissed(actionData);
              setAllowCodes(e.currentTarget.checked);
            }}
          ></s-switch>
          <s-text color="subdued">
            {allowCodes
              ? "On: shoppers can use discount codes on top of the sale prices."
              : "Off: while a sale item is in the cart, codes are rejected for the whole order, including full-price items. Automatic discounts still apply, and so does any code Shopify doesn't let apps reject."}
          </s-text>
        </s-stack>
      </s-section>

      <s-section heading="Preview">
        <s-stack gap="base">
          <s-button icon="view" onClick={onPreview} loading={previewing || undefined} disabled={targets.length === 0 || undefined}>
            Preview prices
          </s-button>
          {targets.length === 0 && <s-text color="subdued">Select products or collections to preview their sale prices.</s-text>}
          {previewError && <s-text tone="critical">{previewError}</s-text>}
          {preview && preview.rows.length === 0 && <s-text>No variants found in your selection.</s-text>}
          {preview && preview.rows.length > 0 && (
            <>
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Variant</s-table-header>
                  <s-table-header>Now</s-table-header>
                  <s-table-header>Sale price</s-table-header>
                  <s-table-header listSlot="secondary">Shoppers see</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {preview.rows.map((row) => (
                    <s-table-row key={row.variantId}>
                      <s-table-cell>{row.name ?? targets.find((t) => t.id === row.productId)?.title ?? "Variant"}</s-table-cell>
                      <s-table-cell>{formatMoney(row.price, preview.currencyCode)}</s-table-cell>
                      <s-table-cell>{row.salePrice === null ? "—" : formatMoney(row.salePrice, preview.currencyCode)}</s-table-cell>
                      <s-table-cell>
                        {row.wasPrice === null
                          ? row.note
                          : `${row.shownPercent}% off, was ${formatMoney(row.wasPrice, preview.currencyCode)}` +
                            (row.shownPercent > row.givenPercent ? ` (you give ${row.givenPercent}%)` : "")}
                      </s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
              <s-text color="subdued">
                Based on today&apos;s prices; nothing has changed in your store.
                {preview.partial ? ` Only the first ${preview.rows.length} variants are shown.` : ""}
              </s-text>
            </>
          )}
        </s-stack>
      </s-section>

      <s-section heading="Schedule">
        <s-stack gap="base">
          <s-checkbox
            label="Start immediately"
            checked={startNow || undefined}
            onChange={(e) => {
              setDismissed(actionData); // which discounts overlap depends on the times
              setStartNow(e.currentTarget.checked);
            }}
          ></s-checkbox>

          {startNote && <s-text color="subdued">{startNote}</s-text>}

          {!startNow && (
            <label>
              <s-text>Starts</s-text>
              <input
                type="datetime-local"
                style={errorFor("startsAt") ? inputErrorStyle : inputStyle}
                value={startsAt}
                onChange={(e) => {
                  touch("startsAt");
                  touch("endsAt");
                  setDismissed(actionData);
                  setStartsAt(e.currentTarget.value);
                }}
                aria-invalid={Boolean(errorFor("startsAt"))}
              />
              {errorFor("startsAt") && (
                <s-text tone="critical" data-has-error="true">
                  {errorFor("startsAt")}
                </s-text>
              )}
            </label>
          )}

          <label>
            <s-text>Ends</s-text>
            <input
              type="datetime-local"
              style={errorFor("endsAt") ? inputErrorStyle : inputStyle}
              value={endsAt}
              onChange={(e) => {
                touch("endsAt");
                setDismissed(actionData);
                setEndsAt(e.currentTarget.value);
              }}
              aria-invalid={Boolean(errorFor("endsAt"))}
            />
            {errorFor("endsAt") && (
              <s-text tone="critical" data-has-error="true">
                {errorFor("endsAt")}
              </s-text>
            )}
          </label>

          <s-text color="subdued">Times are in your computer&apos;s time zone.</s-text>
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
