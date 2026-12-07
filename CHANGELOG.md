# Changelog

## Unreleased

- A sale that fails for good after a lost write response now rolls its prices back.
- `/jobs/tick` answers 503 when a scheduler pass is skipped or fails.
- Plan page: corrected what happens to sales whose start passed during a pause.
- Cloud Run deploy: base image from `mirror.gcr.io`, health check on `/privacy`, production app URLs.
- Tests run on Windows.

## 1.0.0 — 2026-10-21

- Initial release: scheduled percentage / fixed-amount sales on products and collections, exact price
  restore, conflict-safe reverts, Shopify Billing with free trial, GDPR webhooks, encrypted token storage.
