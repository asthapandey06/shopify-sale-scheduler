import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { Outlet, isRouteErrorResponse, useLoaderData, useLocation, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider } from "@shopify/shopify-app-react-router/react";

import { authenticate } from "../shopify.server";
import { config } from "../config.server";
import { ensureShop } from "../services/sale-repo.server";
import { checkPlan } from "../services/plan-check.server";
import { returnedFromPlanApproval } from "../lib/billing-gate";
import { logger } from "../lib/logger";
import { ErrorPage } from "../components/error-page";
import { notFoundCopy } from "../lib/not-found";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, billing } = await authenticate.admin(request);

  // Both at once: the plan check doesn't need the Shop row first (it upserts the row itself), and every admin
  // page waits for this loader. Keeping the stored plan status in sync matters: the background worker relies on it.
  const [shopRow, plan] = await Promise.allSettled([
    ensureShop(session.shop),
    checkPlan(billing, session.shop, { fresh: returnedFromPlanApproval(request.url) }),
  ]);
  if (plan.status === "rejected" && plan.reason instanceof Response) throw plan.reason;
  if (shopRow.status === "rejected") throw shopRow.reason;
  if (plan.status === "rejected") {
    logger.warn("Billing check failed", { shop: session.shop, error: plan.reason as Error });
  }

  return { apiKey: config.apiKey };
};

export default function App() {
  const { apiKey } = useLoaderData<typeof loader>();

  return (
    // shopify-app-react-router 4.x loads Polaris 2 by default. Stay on Polaris 1 (what 3.x loaded) so the
    // admin screens don't change while the app is in App Store review.
    <AppProvider apiKey={apiKey} polarisUrl="https://cdn.shopify.com/shopifycloud/polaris-1.js">
      <s-app-nav>
        <s-link href="/app">Sales</s-link>
        <s-link href="/app/sales/new">Create sale</s-link>
        <s-link href="/app/billing">Plan</s-link>
      </s-app-nav>
      <Outlet />
    </AppProvider>
  );
}

// Shopify needs React Router to catch some thrown responses (auth redirects), so that their headers are
// included in the response. Our own 404s and unexpected errors get a friendly page instead of a blank screen.
export function ErrorBoundary() {
  const error = useRouteError();
  const { pathname } = useLocation();
  if (isRouteErrorResponse(error)) {
    if (error.status === 404) {
      const { title, message } = notFoundCopy(pathname);
      return <ErrorPage title={title} message={message} />;
    }
    return boundary.error(error);
  }
  return (
    <ErrorPage
      title="Something went wrong"
      message="We couldn't load this page. Please try again in a moment. Your prices are not affected."
    />
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
