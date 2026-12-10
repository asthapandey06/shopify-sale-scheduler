import type { PrismaClient } from "@prisma/client";
import prisma from "../db.server";
import { config } from "../config.server";
import { logger } from "../lib/logger";
import { remainingTrialDays, shopFingerprint } from "../lib/trial";

// The HMAC key is the app secret: rotating it forgets past trials (shops get a trial again), which is
// the safe direction. The record outlives shop/redact on purpose; see TrialUsage in schema.prisma.
const fingerprint = (shop: string) => shopFingerprint(shop, config.apiSecret);

/**
 * Remembers the first time a shop's plan was active. Create-only, so it never moves forward on later
 * activations or reinstalls; idempotent and safe under concurrent calls.
 */
export async function recordTrialStart(shop: string, now = new Date(), db: PrismaClient = prisma): Promise<void> {
  await db.trialUsage.upsert({
    where: { shopHash: fingerprint(shop) },
    create: { shopHash: fingerprint(shop), trialStartedAt: now },
    update: {},
  });
}

// Plan checks run on most page loads; one write per shop per process is enough.
const recorded = new Set<string>();

/** Best effort: a failed write only means a returning shop could get its trial again. Never blocks billing. */
export async function noteTrialStart(shop: string): Promise<void> {
  if (recorded.has(shop)) return;
  try {
    await recordTrialStart(shop);
    recorded.add(shop);
  } catch (error) {
    logger.warn("Recording the trial start failed", { shop, error: error as Error });
  }
}

/** Trial days to offer this shop now. Falls back to the full trial if the record can't be read. */
export async function trialDaysFor(shop: string, now = new Date(), db: PrismaClient = prisma): Promise<number> {
  try {
    const row = await db.trialUsage.findUnique({ where: { shopHash: fingerprint(shop) }, select: { trialStartedAt: true } });
    return remainingTrialDays(config.billing.trialDays, row?.trialStartedAt ?? null, now);
  } catch (error) {
    logger.warn("Reading the trial record failed", { shop, error: error as Error });
    return config.billing.trialDays;
  }
}
