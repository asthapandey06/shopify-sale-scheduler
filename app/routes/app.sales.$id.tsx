import { useEffect, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs, ShouldRevalidateFunction } from "react-router";
import { data, useActionData, useFetcher, useLoaderData, useNavigate, useRevalidator } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import {
  HttpError,
  cancelSale,
  deleteSale,
  endSaleNow,
  enforceRateLimit,
  getSaleDetail,
  restoreSale,
} from "../services/sales.server";
import { assertId, toErrorResponse } from "../services/http.server";
import { createShopifyGateway, fetchShopCurrency, fetchVariantNames } from "../services/shopify-gateway.server";
import { findLiveEdits } from "../lib/live-edits";
import { saleWasDeleted } from "../lib/action-result";
import { logger } from "../lib/logger";
import { kickScheduler } from "../services/scheduler.server";
import { config } from "../config.server";
import { BUSY_SKIP_MESSAGE, ITEM_STATUS, SALE_STATUS, type ItemStatus } from "../lib/sale-types";
import { LocalTime, ROUNDING_LABEL, StatusBadge, describeDiscount, formatMoney, gidNumber } from "../components/ui";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const id = assertId(params.id);
  const detail = await getSaleDetail(session.shop, id);
  if (!detail) throw new Response("Not found", { status: 404 });
  const { sale, statusCounts, items } = detail;
  // Independent Shopify lookups, all failure-tolerant: run them together so the page stays quick.
  const applied = items.filter((i) => i.status === ITEM_STATUS.APPLIED);
  const [shopCurrency, variantNames, liveEdits] = await Promise.all([
    sale.currencyCode ? Promise.resolve(null) : fetchShopCurrency(admin, session.shop),
    fetchVariantNames(admin, session.shop, items.map((i) => i.variantId)),
    // While the sale runs, flag a merchant's price edit now, not only once the sale has ended.
    sale.status === SALE_STATUS.ACTIVE
      ? createShopifyGateway(admin, session.shop)
          .getVariantPrices(applied.map((i) => i.variantId))
          .then((live) => findLiveEdits(applied, live))
          .catch((error) => {
            logger.warn("Live price check for the sale page failed", { shop: session.shop, saleId: id, error: error as Error });
            return new Map<string, string>();
          })
      : Promise.resolve(new Map<string, string>()),
  ]);
  const currencyCode = sale.currencyCode ?? shopCurrency;

  return {
    sale: {
      id: sale.id,
      name: sale.name,
      status: sale.status,
      discount: describeDiscount(sale.discountType, sale.discountValue, currencyCode),
      rounding: ROUNDING_LABEL[sale.rounding] ?? sale.rounding,
      targetType: sale.targetType,
      blockCodes: sale.blockCodes,
      targets: sale.targets,
      startsAt: sale.startsAt.toISOString(),
      endsAt: sale.endsAt.toISOString(),
      currencyCode,
      lastError: sale.lastError,
      nextAttemptAt: sale.nextAttemptAt?.toISOString() ?? null,
    },
    statusCounts,
    items: items.map((item) => ({ ...item, name: variantNames.get(item.variantId) ?? null, livePrice: liveEdits.get(item.id) ?? null })),
  };
};

// After a delete the sale is gone: don't reload it (that would 404); the page leaves for the sales list instead.
export const shouldRevalidate: ShouldRevalidateFunction = ({ actionResult, defaultShouldRevalidate }) =>
  saleWasDeleted(actionResult) ? false : defaultShouldRevalidate;

type Intent = "cancel" | "end" | "delete" | "restore";
const INTENTS: Intent[] = ["cancel", "end", "delete", "restore"];

export const action = async ({ request, params }: ActionFunctionArgs) => {
  try {
    const { session } = await authenticate.admin(request);
    enforceRateLimit(session.shop);
    const id = assertId(params.id);
    const form = await request.formData();
    const intent = form.get("intent");
    if (typeof intent !== "string" || !INTENTS.includes(intent as Intent)) {
      throw new HttpError(400, "Unknown action.");
    }

    switch (intent as Intent) {
      case "cancel":
        if (!(await cancelSale(session.shop, id))) throw new HttpError(409, "This sale has already started or ended.");
        return data({ ok: true as const, message: "Sale cancelled" });
      case "end":
        if (!(await endSaleNow(session.shop, id))) throw new HttpError(409, "This sale is not running.");
        kickScheduler();
        return data({ ok: true as const, message: config.schedulerEnabled ? "Ending sale and restoring prices" : "Ending sale. Prices are restored within about a minute." });
      case "restore":
        if (!(await restoreSale(session.shop, id))) throw new HttpError(409, "There are no changed prices to restore.");
        kickScheduler();
        return data({ ok: true as const, message: config.schedulerEnabled ? "Restoring original prices" : "Restoring original prices. This takes up to a minute." });
      case "delete":
        if (!(await deleteSale(session.shop, id))) {
          throw new HttpError(409, "Only finished sales with no changed prices can be deleted.");
        }
        // Not a server redirect: reloading this page's data after the delete would 404 and show an error page.
        return data({ ok: true as const, message: "Sale deleted", deleted: true as const });
    }
  } catch (error) {
    return toErrorResponse(error, { route: "sales.detail" });
  }
};

const ITEM_LABEL: Record<ItemStatus, string> = {
  PENDING: "Waiting",
  APPLIED: "On sale",
  REVERTED: "Restored",
  SKIPPED: "Skipped",
  CONFLICT: "Edited during sale",
  FAILED: "Failed",
};

const TRANSITIONAL = new Set(["ACTIVATING", "REVERTING"]);

const CONFIRM_LABEL: Record<Intent, string> = {
  cancel: "Yes, cancel sale",
  end: "Yes, end sale",
  delete: "Yes, delete",
  restore: "Yes, restore prices",
};

export default function SaleDetail() {
  const { sale, statusCounts, items } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const shopify = useAppBridge();
  const busy = fetcher.state !== "idle";

  const navigate = useNavigate();

  const result = fetcher.data ?? actionData;
  useEffect(() => {
    if (!result) return;
    shopify.toast.show(result.message, { isError: !result.ok });
    if (saleWasDeleted(result)) navigate("/app");
  }, [result, shopify, navigate]);

  // Poll while the worker is changing prices, or when a start/end time is near.
  useEffect(() => {
    const soon = (iso: string) => Math.abs(new Date(iso).getTime() - Date.now()) < 2 * 60_000;
    const shouldPoll =
      TRANSITIONAL.has(sale.status) ||
      (sale.status === "SCHEDULED" && soon(sale.startsAt)) ||
      (sale.status === "ACTIVE" && soon(sale.endsAt));
    if (!shouldPoll) return;
    const timer = setInterval(() => {
      if (revalidator.state === "idle") void revalidator.revalidate();
    }, 5000);
    return () => clearInterval(timer);
  }, [sale.status, sale.startsAt, sale.endsAt, revalidator]);

  // Inline confirmation (native confirm() dialogs are unreliable inside the admin iframe).
  const [confirming, setConfirming] = useState<{ intent: Intent; text: string } | null>(null);
  const act = (intent: Intent, confirmText?: string) => {
    if (confirmText) {
      setConfirming({ intent, text: confirmText });
      return;
    }
    setConfirming(null);
    fetcher.submit({ intent }, { method: "post" });
  };

  const applied = statusCounts[ITEM_STATUS.APPLIED] ?? 0;
  const total = Object.values(statusCounts).reduce((a, b) => a + (b ?? 0), 0);

  return (
    <s-page heading={sale.name}>
      <s-link slot="breadcrumb-actions" href="/app">
        Sales
      </s-link>

      {sale.status === "SCHEDULED" && (
        <s-button slot="secondary-actions" tone="critical" disabled={busy || undefined} onClick={() => act("cancel", "Cancel this sale? Prices will not change.")}>
          Cancel sale
        </s-button>
      )}
      {sale.status === "ACTIVE" && (
        <s-button slot="primary-action" variant="primary" disabled={busy || undefined} onClick={() => act("end", "End this sale now and restore original prices?")}>
          End sale now
        </s-button>
      )}
      {sale.status === "FAILED" && applied > 0 && (
        <s-button slot="primary-action" variant="primary" disabled={busy || undefined} onClick={() => act("restore")}>
          Restore original prices
        </s-button>
      )}
      {["COMPLETED", "CANCELLED", "FAILED"].includes(sale.status) && applied === 0 && (
        <s-button slot="secondary-actions" tone="critical" disabled={busy || undefined} onClick={() => act("delete", "Delete this sale and its history?")}>
          Delete
        </s-button>
      )}

      {confirming && (
        <s-banner tone="warning" heading="Please confirm">
          <s-stack gap="small-200">
            <s-paragraph>{confirming.text}</s-paragraph>
            <s-stack direction="inline" gap="small-200">
              <s-button
                variant="primary"
                tone={confirming.intent === "end" ? undefined : "critical"}
                disabled={busy || undefined}
                onClick={() => act(confirming.intent)}
              >
                {CONFIRM_LABEL[confirming.intent]}
              </s-button>
              <s-button onClick={() => setConfirming(null)}>Keep it</s-button>
            </s-stack>
          </s-stack>
        </s-banner>
      )}

      {sale.lastError && (
        <s-banner tone={sale.status === "FAILED" ? "critical" : "warning"} heading="Attention">
          <s-paragraph>{sale.lastError}</s-paragraph>
          {sale.nextAttemptAt && (
            <s-paragraph>
              Next attempt: <LocalTime iso={sale.nextAttemptAt} />
            </s-paragraph>
          )}
        </s-banner>
      )}

      <s-section heading="Summary">
        <s-stack gap="small-200">
          <s-stack direction="inline" gap="small-200" alignItems="center">
            <StatusBadge status={sale.status} />
            <s-text>{sale.discount}</s-text>
            <s-text color="subdued">· {sale.rounding}</s-text>
          </s-stack>
          <s-text>
            Starts <LocalTime iso={sale.startsAt} /> · Ends <LocalTime iso={sale.endsAt} />
          </s-text>
          <s-text color="subdued">Discount codes on sale products: {sale.blockCodes ? "Off" : "On"}</s-text>
          <s-text color="subdued">
            {sale.targetType === "PRODUCTS" ? "Products" : "Collections"}:{" "}
            {sale.targets.slice(0, 5).map((t) => t.title).join(", ")}
            {sale.targets.length > 5 ? ` and ${sale.targets.length - 5} more` : ""}
          </s-text>
          {total > 0 && (
            <s-text color="subdued">
              {Object.entries(statusCounts)
                .map(([status, count]) => `${count} ${ITEM_LABEL[status as ItemStatus].toLowerCase()}`)
                .join(" · ")}
            </s-text>
          )}
        </s-stack>
      </s-section>

      {items.length > 0 && (
        <s-section heading="Variants" padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Variant</s-table-header>
              <s-table-header>Original</s-table-header>
              <s-table-header>Sale price</s-table-header>
              <s-table-header listSlot="secondary">Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {items.map((item) => (
                <s-table-row key={item.id}>
                  <s-table-cell>
                    <s-link href={`shopify://admin/products/${gidNumber(item.productId)}/variants/${gidNumber(item.variantId)}`} target="_top">
                      {item.name ?? `#${gidNumber(item.variantId)}`}
                    </s-link>
                  </s-table-cell>
                  <s-table-cell>
                    {item.status === ITEM_STATUS.SKIPPED && item.message === BUSY_SKIP_MESSAGE
                      ? "—"
                      : formatMoney(item.originalPrice, sale.currencyCode)}
                  </s-table-cell>
                  <s-table-cell>
                    {item.status === "SKIPPED" ? "—" : formatMoney(item.salePrice, sale.currencyCode)}
                  </s-table-cell>
                  <s-table-cell>
                    {item.livePrice !== null ? "Edited during sale" : (ITEM_LABEL[item.status as ItemStatus] ?? item.status)}
                    {item.livePrice !== null ? (
                      <s-text color="subdued">
                        {" "}
                        · Price is now {formatMoney(item.livePrice, sale.currencyCode)}; it will be left as you set it when the sale ends
                      </s-text>
                    ) : item.message ? (
                      <s-text color="subdued"> · {item.message}</s-text>
                    ) : null}
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
          {total > items.length && (
            <s-box padding="base">
              <s-text color="subdued">Showing the first {items.length} of {total} variants.</s-text>
            </s-box>
          )}
        </s-section>
      )}
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
