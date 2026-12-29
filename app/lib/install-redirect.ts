/**
 * Decides whether a request to the app's root URL should go straight to Shopify's install (grant) screen.
 *
 * Shopify's App Store check "Immediately authenticates after install" opens the app URL with `?shop=` for a
 * store that has never installed the app and expects to land on `admin.shopify.com/store/<shop>/app/grant`.
 * Sending such a request to `/app` makes the library redirect into the embedded admin URL instead, which the
 * checker can't follow. So a top-level request for a shop we hold no session for starts the install here.
 *
 * Embedded loads (`embedded=1` or an `id_token`) are left alone: right after the merchant approves the install,
 * Shopify opens the app embedded before any session exists, and token exchange creates it in `/app`.
 */

const SHOP_DOMAIN = /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/;

export function validShopDomain(value: string | null): string | null {
  if (!value) return null;
  const shop = value.trim().toLowerCase();
  return shop.length <= 255 && SHOP_DOMAIN.test(shop) ? shop : null;
}

/**
 * The shop of a top-level (not embedded) request, which should start an install if we hold no session for it.
 * Null when the request should carry on as before.
 */
export function topLevelShop(params: URLSearchParams): string | null {
  if (params.get("embedded") === "1" || params.get("id_token")) return null;
  return validShopDomain(params.get("shop"));
}

/** Shopify's install entry point for the shop; it shows the grant screen (`/app/grant`). */
export function installUrl(shop: string, apiKey: string): string {
  const store = shop.replace(/\.myshopify\.com$/, "");
  return `https://admin.shopify.com/store/${store}/oauth/install?client_id=${encodeURIComponent(apiKey)}`;
}

/**
 * Whether the public landing page is showing inside the Shopify admin, where it should never appear.
 * The admin's back arrow (on a page with no breadcrumb) opens the app's root URL inside the admin frame,
 * which would show the marketing page there. With App Bridge loaded we can move to the Sales list instead.
 */
export function landingShownInAdmin(env: { framed: boolean; appBridgeLoaded: boolean }): boolean {
  return env.framed && env.appBridgeLoaded;
}
