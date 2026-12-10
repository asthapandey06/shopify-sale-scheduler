// Free-trial accounting (QA N4): a shop gets the trial once, not once per install.
//
// The record that remembers a trial survives uninstall and shop/redact, so it holds no store data:
// only a keyed one-way fingerprint of the shop domain and the date the trial started.

import { createHmac } from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;

/** Keyed SHA-256 of the normalized shop domain. Not reversible without the key. */
export function shopFingerprint(shop: string, key: string): string {
  if (!key) throw new Error("shopFingerprint needs a key");
  return createHmac("sha256", key).update(shop.trim().toLowerCase()).digest("hex");
}

/**
 * Trial days still owed: the configured trial minus whole days since the first trial started.
 * A shop that never had a trial gets the full trial. Never negative, never more than `trialDays`.
 */
export function remainingTrialDays(trialDays: number, trialStartedAt: Date | null, now: Date): number {
  const full = Math.max(0, Math.floor(trialDays));
  if (!trialStartedAt) return full;
  const usedDays = Math.floor(Math.max(0, now.getTime() - trialStartedAt.getTime()) / DAY_MS);
  return Math.max(0, Math.min(full, full - usedDays));
}
