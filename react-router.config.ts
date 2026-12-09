import type { Config } from "@react-router/dev/config";

/**
 * React Router (7.18.7) refuses an action request (delete, preview, create...) when the browser's `Origin` does
 * not equal the address the server believes it has. Behind a proxy such as Cloud Run that address starts with
 * `http://` while the browser's starts with `https://`, so every action answered "400 Bad Request" in production.
 * Listing our own host fixes that. The wildcard covers Cloud Run (`*.run.app`); a custom domain is added from
 * SHOPIFY_APP_URL when it is set while building.
 *
 * This is not a weakening of CSRF protection: every action also requires a Shopify session token, sent in a
 * header, which another site cannot supply (no cookies are used for auth).
 */
const appHost = (() => {
  try {
    return process.env.SHOPIFY_APP_URL ? new URL(process.env.SHOPIFY_APP_URL).host : null;
  } catch {
    return null;
  }
})();

export default {
  allowedActionOrigins: ["**.run.app", ...(appHost ? [appHost] : [])],
} satisfies Config;
