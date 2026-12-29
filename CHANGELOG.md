# Changelog

## Unreleased

- Sales list loads faster: its database and Shopify reads start together instead of one after another, the
  admin layout checks the plan while it records the shop, and the shop currency shown for scheduled sales is
  remembered for 15 minutes. Each load logs a "Sales page timing" line with how long each read took.
- Billing: approving the plan on a store without a payment method (such as an App Store review store) no longer
  sends the merchant back to the Plan page on every tab. Shopify makes that charge a test charge even when a live
  one was requested, and plan checks now include test charges. The first page after approval re-checks the plan.
- Security: updated `@shopify/shopify-app-react-router` to 4.0.7 (pulls in `@shopify/shopify-api` 15.1.5) and
  `@shopify/shopify-app-session-storage-prisma` to 11.0.7 for Shopify's ID token validation fix. Admin pages stay on
  Polaris 1.
- Renamed the app to SaleAhead.
- Creating a sale warns when discount codes or automatic discounts would apply on top of the sale prices
  (new `write_discounts` permission).
- "Allow discount codes on sale products" switch (off by default): a checkout Function rejects codes while a sale
  item is in the cart.
- Creating a sale warns when shoppers would see a bigger discount than the one chosen.
- "Preview prices" button on Create sale lists sale prices before anything is scheduled.
- Privacy policy rewritten: data handled, purposes and legal basis, providers, transfers, retention and rights.
- A sale that fails for good after a lost write response now rolls its prices back.
- `/jobs/tick` answers 503 when a scheduler pass is skipped or fails.
- Plan page: corrected what happens to sales whose start passed during a pause.
- Cloud Run deploy: base image from `mirror.gcr.io`, health check on `/privacy`, production app URLs.
- A Shopify HTTP failure now shows its status code instead of "[object Response]".
- Tests run on Windows.

## 1.0.0 — 2026-10-21

- Initial release: scheduled percentage / fixed-amount sales on products and collections, exact price
  restore, conflict-safe reverts, Shopify Billing with free trial, GDPR webhooks, encrypted token storage.
