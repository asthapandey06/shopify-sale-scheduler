import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { returnedFromPlanApproval, shouldRedirectToPlan } from "../lib/billing-gate";
import { ITEM_STATUS } from "../lib/sale-types";
import {
  getSalesSummary,
  isShopPaused,
  listSales,
  SALES_LIST_LIMIT,
} from "../services/sales.server";
import { checkPlan } from "../services/plan-check.server";
import { trialDaysFor } from "../services/trial.server";
import { fetchShopCurrency } from "../services/shopify-gateway.server";
import { capList } from "../lib/paging";
import { buildSummaryTiles } from "../lib/sales-summary";
import { LocalTime, StatusBadge, describeDiscount } from "../components/ui";
import { shortenName } from "../lib/format";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, billing, redirect, admin } = await authenticate.admin(request);
  const shop = session.shop;

  // On install and reinstall, merchants without a plan go straight to the plan
  // page to approve (or decline) the charge (App Store requirement 1.2.2); see shouldRedirectToPlan
  // for the exceptions (prices still changed, or paused with history to read).
  const check = await checkPlan(billing, shop, { fresh: returnedFromPlanApproval(request.url) });
  const paused = await isShopPaused(shop);
  const changedPrices = check.hasActivePayment || paused ? 0 : await prisma.saleItem.count({ where: { shop, status: ITEM_STATUS.APPLIED } });
  if (shouldRedirectToPlan({ hasActivePayment: check.hasActivePayment, paused, changedPrices })) throw redirect("/app/billing");

  const [allSales, summary] = await Promise.all([listSales(shop), getSalesSummary(shop)]);
  const running = summary.running;
  const { items: sales, more: moreSales } = capList(allSales, SALES_LIST_LIMIT);
  // A sale has no currency until it is first snapshotted; scheduled ones show the shop's.
  const shopCurrency = sales.some((s) => !s.currencyCode) ? await fetchShopCurrency(admin, shop) : null;

  return {
    hasPlan: check.hasActivePayment,
    paused,
    running,
    // No strip for a shop without sales: the empty state below explains how to start.
    summaryTiles: allSales.length > 0 ? buildSummaryTiles(summary, { paused }) : [],
    moreSales,
    salesLimit: SALES_LIST_LIMIT,
    trialDays: check.hasActivePayment ? 0 : await trialDaysFor(shop),
    sales: sales.map((s) => ({
      id: s.id,
      name: s.name,
      status: s.status,
      discount: describeDiscount(s.discountType, s.discountValue, s.currencyCode ?? shopCurrency),
      targets: s.targets.length,
      targetType: s.targetType,
      startsAt: s.startsAt.toISOString(),
      endsAt: s.endsAt.toISOString(),
      lastError: s.lastError,
    })),
  };
};

export default function SalesIndex() {
  const { sales, moreSales, salesLimit, hasPlan, paused, running, summaryTiles, trialDays } =
    useLoaderData<typeof loader>();

  return (
    <s-page heading="Scheduled sales">
      <s-button slot="primary-action" variant="primary" href="/app/sales/new">
        Create sale
      </s-button>

      {paused && (
        <s-banner tone="info" heading="SaleAhead is paused">
          <s-paragraph>
            {running > 0
              ? "Scheduled sales are on hold. Running sales are ending and their prices are being restored."
              : "Scheduled sales are on hold. Your sales history is kept."}
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/billing">
            Resume
          </s-button>
        </s-banner>
      )}

      {!hasPlan && !paused && (
        <s-banner tone="warning" heading="Choose a plan to run sales">
          <s-paragraph>
            {trialDays > 0
              ? `Start your ${trialDays}-day free trial to schedule your first sale.`
              : "Subscribe to schedule sales."}
          </s-paragraph>
          <s-button slot="secondary-actions" href="/app/billing">
            View plan
          </s-button>
        </s-banner>
      )}

      {running > 0 && (
        <s-banner tone="info" heading="Sales are running">
          <s-paragraph>
            End running sales before uninstalling the app so original prices are restored. After uninstall, Shopify
            no longer lets the app change your prices.
          </s-paragraph>
        </s-banner>
      )}

      {summaryTiles.length > 0 && (
        <s-section accessibilityLabel="Sales summary">
          <s-query-container>
            <s-grid gridTemplateColumns="@container (inline-size > 640px) 1fr 1fr 1fr 1fr, 1fr" gap="base">
              {summaryTiles.map((tile) => (
                <s-grid-item key={tile.key}>
                  <s-box padding="base" border="base" borderRadius="base" background="base">
                    <s-stack gap="small-200">
                      <s-stack direction="inline" gap="small-200" alignItems="center">
                        <s-text color="subdued">{tile.heading}</s-text>
                        {tile.badge && <s-badge tone={tile.badge.tone}>{tile.badge.text}</s-badge>}
                      </s-stack>
                      <s-heading>{tile.value}</s-heading>
                      {tile.detail.kind === "time" ? (
                        <s-text color="subdued">
                          {tile.detail.label} <LocalTime iso={tile.detail.iso} />
                        </s-text>
                      ) : tile.detail.kind === "link" ? (
                        <s-link href={tile.detail.href}>{tile.detail.text}</s-link>
                      ) : (
                        <s-text color="subdued">{tile.detail.text}</s-text>
                      )}
                    </s-stack>
                  </s-box>
                </s-grid-item>
              ))}
            </s-grid>
          </s-query-container>
        </s-section>
      )}

      {sales.length === 0 ? (
        <s-section>
          <s-stack gap="base" alignItems="center">
            <s-heading>Schedule your first sale</s-heading>
            <s-paragraph>
              Pick products or collections, set a discount and a start and end time. Prices change automatically and
              go back to exactly what they were when the sale ends.
            </s-paragraph>
            <s-button variant="primary" href="/app/sales/new">
              Create sale
            </s-button>
          </s-stack>
        </s-section>
      ) : (
        <s-section padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">Sale</s-table-header>
              <s-table-header listSlot="secondary">Status</s-table-header>
              <s-table-header>Discount</s-table-header>
              <s-table-header>Starts</s-table-header>
              <s-table-header>Ends</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {sales.map((sale) => (
                <s-table-row key={sale.id}>
                  <s-table-cell>
                    <span title={sale.name}>
                      <s-link href={`/app/sales/${sale.id}`} accessibilityLabel={sale.name}>
                        {shortenName(sale.name)}
                      </s-link>
                    </span>
                    <s-text color="subdued">
                      {" "}
                      · {sale.targets} {sale.targetType === "PRODUCTS" ? "product" : "collection"}
                      {sale.targets === 1 ? "" : "s"}
                    </s-text>
                  </s-table-cell>
                  <s-table-cell>
                    <StatusBadge status={sale.status} />
                  </s-table-cell>
                  <s-table-cell>{sale.discount}</s-table-cell>
                  <s-table-cell>
                    <span style={{ whiteSpace: "nowrap" }}>
                      <LocalTime iso={sale.startsAt} />
                    </span>
                  </s-table-cell>
                  <s-table-cell>
                    <span style={{ whiteSpace: "nowrap" }}>
                      <LocalTime iso={sale.endsAt} />
                    </span>
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
          {moreSales && (
            <s-box padding="base">
              <s-text color="subdued">Showing the newest {salesLimit} sales. Older sales are not listed.</s-text>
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
