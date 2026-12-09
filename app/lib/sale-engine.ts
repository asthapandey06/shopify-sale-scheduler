import { moneyEquals } from "./money.ts";
import { computeSalePrice } from "./pricing.ts";
import type { Logger } from "./logger.ts";
import {
  ITEM_STATUS,
  LeaseLostError,
  PermanentError,
  SALE_STATUS,
  BUSY_SKIP_MESSAGE,
  type AdminGateway,
  type ItemStatus,
  type NewSaleItem,
  type SaleItemRecord,
  type SalePatch,
  type SaleRecord,
  type SaleRepo,
  type SaleStatus,
} from "./sale-types.ts";

/**
 * Applies and reverts scheduled sales.
 *
 * Safety properties:
 * - Original prices are snapshotted to the database BEFORE anything is written
 *   to Shopify, so a crash at any point can always be reverted.
 * - Work is resumable and idempotent: re-running a step writes the same values.
 * - A per-shop lease guarantees only one worker touches a shop's prices at a
 *   time, even with several app instances.
 * - On revert, a variant is only restored if its price is still the sale price;
 *   if the merchant edited it during the sale, their edit wins.
 * - Reverts never give up; a failed activation that already changed prices is
 *   rolled back automatically.
 */

export interface EngineDeps {
  repo: SaleRepo;
  gateway: (shop: string) => Promise<AdminGateway>;
  now: () => Date;
  logger: Logger;
  /** Identifies this worker for the shop lease. */
  owner: string;
  maxVariantsPerSale: number;
  leaseMs?: number;
  maxActivationAttempts?: number;
  /** Variants per Shopify mutation / lookup call. */
  batchSize?: number;
}

export interface TickResult {
  processed: number;
  skippedLocked: number;
  errors: number;
}

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const DEFAULT_MAX_ACTIVATION_ATTEMPTS = 5;
const DEFAULT_BATCH = 100;
const CODE_BLOCK_START_MESSAGE =
  "Couldn't turn on discount code blocking, so the sale did not start and no prices were changed. Try again, or allow discount codes for this sale.";

export function backoffMs(attempt: number, capMs: number): number {
  return Math.min(capMs, 60_000 * 2 ** Math.max(0, attempt - 1));
}

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

function groupByProduct<T extends { productId: string }>(items: T[]): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const list = groups.get(item.productId) ?? [];
    list.push(item);
    groups.set(item.productId, list);
  }
  return groups;
}

function sameCompareAt(a: string | null, b: string | null): boolean {
  return a === null || b === null ? a === b : moneyEquals(a, b);
}

/** Readable text for `lastError` (shown to merchants) and logs. */
function errorMessage(error: unknown): string {
  // The Shopify library throws a Response for some HTTP failures; stringified it reads "[object Response]".
  if (error instanceof Response) {
    return `Shopify request failed (HTTP ${`${error.status} ${error.statusText}`.trim()})`;
  }
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "Unexpected error";
  return message.slice(0, 500);
}

export function createSaleEngine(deps: EngineDeps) {
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const maxActivationAttempts = deps.maxActivationAttempts ?? DEFAULT_MAX_ACTIVATION_ATTEMPTS;
  const batchSize = deps.batchSize ?? DEFAULT_BATCH;
  const { repo, logger, owner } = deps;

  const lease = () => new Date(deps.now().getTime() + leaseMs);
  // Fencing: every price write is preceded by a renew, so a worker whose lease expired and was taken
  // over by another instance stops instead of writing concurrently.
  const renew = async (shop: string) => {
    if (!(await repo.renewShop(shop, owner, lease()))) throw new LeaseLostError(shop);
  };

  async function snapshot(sale: SaleRecord, gateway: AdminGateway): Promise<void> {
    const currencyCode = sale.currencyCode ?? (await gateway.getShopCurrency());
    if (!sale.currencyCode) {
      await repo.updateSale(sale.shop, sale.id, { currencyCode });
    }

    const variants = await gateway.listTargetVariants(
      sale.targetType,
      sale.targets.map((t) => t.id),
      deps.maxVariantsPerSale,
    );
    if (variants.length > deps.maxVariantsPerSale) {
      throw new PermanentError(
        `This sale covers more than ${deps.maxVariantsPerSale} variants. Split it into smaller sales.`,
      );
    }
    if (variants.length === 0) {
      throw new PermanentError("The selected products or collections have no variants.");
    }

    const busy = await repo.findBusyVariants(sale.shop, sale.id, variants.map((v) => v.id));
    const items: NewSaleItem[] = variants.map((variant) => {
      const base = {
        saleId: sale.id,
        shop: sale.shop,
        productId: variant.productId,
        variantId: variant.id,
        originalPrice: variant.price,
        originalCompareAtPrice: variant.compareAtPrice,
      };
      if (busy.has(variant.id)) {
        return { ...base, salePrice: variant.price, saleCompareAtPrice: variant.compareAtPrice, status: ITEM_STATUS.SKIPPED, message: BUSY_SKIP_MESSAGE };
      }
      const result = computeSalePrice({
        price: variant.price,
        compareAtPrice: variant.compareAtPrice,
        discountType: sale.discountType,
        discountValue: sale.discountValue,
        rounding: sale.rounding,
        currencyCode,
      });
      if (!result.ok) {
        return { ...base, salePrice: variant.price, saleCompareAtPrice: variant.compareAtPrice, status: ITEM_STATUS.SKIPPED, message: result.reason };
      }
      return { ...base, salePrice: result.salePrice, saleCompareAtPrice: result.compareAtPrice, status: ITEM_STATUS.PENDING, message: null };
    });

    // A long snapshot may outlive the lease; don't save it if another worker took over meanwhile.
    await renew(sale.shop);
    await repo.insertItems(items);
    await repo.audit({
      shop: sale.shop,
      saleId: sale.id,
      action: "sale.snapshot",
      detail: { variants: items.length, toChange: items.filter((i) => i.status === ITEM_STATUS.PENDING).length },
    });
  }

  async function writePrices(
    shop: string,
    gateway: AdminGateway,
    items: SaleItemRecord[],
    pick: (item: SaleItemRecord) => { price: string; compareAtPrice: string | null },
    successStatus: ItemStatus,
    failureStatus: ItemStatus,
  ): Promise<{ succeeded: number; failed: number }> {
    let succeeded = 0;
    let failed = 0;
    for (const [productId, productItems] of groupByProduct(items)) {
      for (const part of chunk(productItems, batchSize)) {
        await renew(shop);
        const result = await gateway.updateVariantPrices(
          productId,
          part.map((item) => ({ id: item.variantId, ...pick(item) })),
        );
        const byVariant = new Map(part.map((item) => [item.variantId, item]));
        const updates: { id: string; status: ItemStatus; message: string | null }[] = [];
        for (const variantId of result.updated) {
          const item = byVariant.get(variantId);
          if (item) updates.push({ id: item.id, status: successStatus, message: null });
        }
        for (const failure of result.failed) {
          const item = byVariant.get(failure.id);
          if (item) updates.push({ id: item.id, status: failureStatus, message: failure.message.slice(0, 500) });
        }
        await repo.setItemStatuses(updates);
        succeeded += result.updated.length;
        failed += result.failed.length;
      }
    }
    return { succeeded, failed };
  }

  /**
   * Checks PENDING items against live prices before writing. A retry may come long after the snapshot,
   * or after a write whose response was lost, so only items still at their original price are returned.
   */
  async function unwrittenAtOriginalPrice(gateway: AdminGateway, items: SaleItemRecord[]): Promise<SaleItemRecord[]> {
    const toWrite: SaleItemRecord[] = [];
    for (const part of chunk(items, batchSize)) {
      const live = await gateway.getVariantPrices(part.map((i) => i.variantId));
      const statusUpdates: { id: string; status: ItemStatus; message: string | null }[] = [];
      for (const item of part) {
        const current = live.get(item.variantId);
        if (!current) {
          statusUpdates.push({ id: item.id, status: ITEM_STATUS.SKIPPED, message: "Variant no longer exists" });
        } else if (moneyEquals(current.price, item.originalPrice)) {
          toWrite.push(item);
        } else if (moneyEquals(current.price, item.salePrice)) {
          // An earlier attempt's write reached Shopify but its response was lost.
          statusUpdates.push({ id: item.id, status: ITEM_STATUS.APPLIED, message: null });
        } else {
          statusUpdates.push({
            id: item.id,
            status: ITEM_STATUS.CONFLICT,
            message: `Price was edited before the sale started (now ${current.price}); left unchanged`,
          });
        }
      }
      await repo.setItemStatuses(statusUpdates);
    }
    return toWrite;
  }

  /** Compare-and-set status change; false (and a log line) if someone else changed the sale first. */
  async function transition(sale: SaleRecord, expected: SaleStatus, patch: SalePatch): Promise<boolean> {
    const updated = await repo.updateSale(sale.shop, sale.id, patch, expected);
    if (!updated) {
      logger.warn("Sale status changed concurrently; leaving it as is", { shop: sale.shop, saleId: sale.id, expected });
    }
    return updated;
  }

  /** The merchant paused SaleAhead while this sale was starting: undo whatever was written. */
  async function rollBackForPause(sale: SaleRecord): Promise<void> {
    const rolledBack = await transition(sale, SALE_STATUS.ACTIVATING, {
      status: SALE_STATUS.REVERTING,
      endsAt: deps.now(),
      attempts: 0,
      nextAttemptAt: null,
      lastError: "SaleAhead was paused while this sale was starting, so its original prices are being restored.",
    });
    if (rolledBack) await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.paused_while_starting" });
  }

  async function activate(sale: SaleRecord): Promise<void> {
    const now = deps.now();

    if (sale.status === SALE_STATUS.SCHEDULED && sale.endsAt.getTime() <= now.getTime()) {
      const missed = await transition(sale, SALE_STATUS.SCHEDULED, {
        status: SALE_STATUS.FAILED,
        lastError: "The sale window passed before it could start (SaleAhead was paused, offline or unreachable).",
      });
      if (missed) await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.missed" });
      return;
    }

    // Paused by the merchant (checked here too in case the pause landed after findDueSales): wait.
    if (sale.status === SALE_STATUS.SCHEDULED && (await repo.isShopPaused(sale.shop))) return;

    // A merchant cancel can land between reading the sale and this write; then it must not start.
    if (sale.status === SALE_STATUS.SCHEDULED && !(await transition(sale, SALE_STATUS.SCHEDULED, { status: SALE_STATUS.ACTIVATING }))) {
      return;
    }
    if (sale.status === SALE_STATUS.ACTIVATING && (await repo.isShopPaused(sale.shop))) {
      await rollBackForPause(sale);
      return;
    }

    // Set as the activation proceeds, so the failure handler knows whether any price could have changed.
    let freshSnapshot = false;
    let pricesMayBeWritten = false;
    try {
      if (!(await repo.isBillingActive(sale.shop))) {
        throw new PermanentError("The shop has no active subscription. Choose a plan to run sales.", "NO_ACTIVE_SUBSCRIPTION", true);
      }
      const gateway = await deps.gateway(sale.shop);
      if (sale.blockCodes) {
        // The merchant may have deleted or switched off the discount since the sale was created. Checked before the
        // snapshot, so a failure leaves nothing to undo.
        try {
          await gateway.ensureCodeBlockActive();
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          // Shopify's own text stays in the log; the merchant gets a fixed message.
          logger.warn("Code blocking discount could not be made active", { shop: sale.shop, saleId: sale.id, error: errorMessage(error) });
          throw new PermanentError(CODE_BLOCK_START_MESSAGE, "CODE_BLOCK_DISCOUNT_UNAVAILABLE");
        }
      }
      // A snapshot taken just now already read live prices; only a resumed activation re-checks them.
      freshSnapshot = (await repo.countItems(sale.id)) === 0;
      if (freshSnapshot) await snapshot(sale, gateway);
      const unwritten = await repo.listItems(sale.id, [ITEM_STATUS.PENDING]);
      const pending = freshSnapshot ? unwritten : await unwrittenAtOriginalPrice(gateway, unwritten);

      // Code blocking goes first: if it can't be set up, the sale fails with every price unchanged, instead of
      // running for a while with codes allowed. Already applied items (a resumed activation) are marked again.
      let marked: string[] = [];
      if (sale.blockCodes) {
        const applied = await repo.listItems(sale.id, [ITEM_STATUS.APPLIED]);
        marked = [...applied, ...pending].map((i) => i.variantId);
        await renew(sale.shop);
        try {
          await gateway.setCodeBlock(marked, true);
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          logger.warn("Code blocking marker could not be written", { shop: sale.shop, saleId: sale.id, error: errorMessage(error) });
          throw new PermanentError(CODE_BLOCK_START_MESSAGE, "CODE_BLOCK_MARK_FAILED");
        }
      }

      pricesMayBeWritten = true;
      const { failed } = await writePrices(
        sale.shop,
        gateway,
        pending,
        (item) => ({ price: item.salePrice, compareAtPrice: item.saleCompareAtPrice }),
        ITEM_STATUS.APPLIED,
        ITEM_STATUS.FAILED,
      );

      if (sale.blockCodes && failed > 0) {
        // Variants that did not get the sale price shouldn't block codes. Best effort: the end of the sale clears
        // every mark anyway, so a failure here doesn't stop the sale from starting.
        const nowApplied = new Set((await repo.listItems(sale.id, [ITEM_STATUS.APPLIED])).map((i) => i.variantId));
        const stale = marked.filter((id) => !nowApplied.has(id));
        try {
          await renew(sale.shop);
          if (stale.length > 0) await gateway.setCodeBlock(stale, false);
        } catch (error) {
          if (error instanceof LeaseLostError) throw error;
          logger.warn("Could not clear code blocking on variants that were not discounted", { shop: sale.shop, saleId: sale.id, error: errorMessage(error) });
        }
      }

      // Paused while prices were being written: don't leave a sale running on a paused shop.
      if (await repo.isShopPaused(sale.shop)) {
        await rollBackForPause(sale);
        return;
      }
      await renew(sale.shop);
      const activated = await transition(sale, SALE_STATUS.ACTIVATING, {
        status: SALE_STATUS.ACTIVE,
        appliedAt: deps.now(),
        attempts: 0,
        nextAttemptAt: null,
        lastError: failed > 0 ? `${failed} variant(s) could not be updated. See the item list for details.` : null,
      });
      // e.g. the app was uninstalled meanwhile: keep that status; written prices stay recorded as APPLIED.
      if (!activated) return;
      await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.activated", detail: { failedVariants: failed } });
      logger.info("Sale activated", { shop: sale.shop, saleId: sale.id, failedVariants: failed });
    } catch (error) {
      // Not a failed attempt: the new lease holder carries on from the saved state.
      if (error instanceof LeaseLostError) throw error;
      const attempts = sale.attempts + 1;
      const message = errorMessage(error);
      const permanent = error instanceof PermanentError;
      const reason = error instanceof PermanentError ? error.reason : undefined;
      // A problem with the merchant's own state (no subscription) is reported, not a system error.
      const logFailure = (text: string) =>
        (error instanceof PermanentError && error.callerState ? logger.warn : logger.error)(text, {
          shop: sale.shop,
          saleId: sale.id,
          error: message,
          reason,
          attempts,
        });

      if ((permanent || attempts >= maxActivationAttempts) && freshSnapshot && !pricesMayBeWritten) {
        // The snapshot was saved but no price was written: end the sale cleanly as failed instead of rolling back.
        const waiting = await repo.listItems(sale.id, [ITEM_STATUS.PENDING]);
        if (sale.blockCodes && waiting.length > 0) {
          // Some marks may have been set before the failure; clear them (best effort).
          try {
            await renew(sale.shop);
            await (await deps.gateway(sale.shop)).setCodeBlock(waiting.map((i) => i.variantId), false);
          } catch (cleanupError) {
            if (cleanupError instanceof LeaseLostError) throw cleanupError;
            logger.warn("Could not clear code blocking after a failed start", { shop: sale.shop, saleId: sale.id, error: errorMessage(cleanupError) });
          }
        }
        await repo.setItemStatuses(waiting.map((i) => ({ id: i.id, status: ITEM_STATUS.SKIPPED, message: "The sale did not start" })));
        const failedClean = await transition(sale, SALE_STATUS.ACTIVATING, { status: SALE_STATUS.FAILED, attempts, nextAttemptAt: null, lastError: message });
        if (failedClean) {
          await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.activation_failed", detail: { message, attempts, reason } });
          logFailure("Sale activation failed before any price was written");
        }
        return;
      }

      if (permanent || attempts >= maxActivationAttempts) {
        // PENDING items count too: a write may have reached Shopify while its response (and our bookkeeping)
        // was lost. revert() compares live prices, so it leaves never-written variants alone.
        const applied = await repo.listItems(sale.id, [ITEM_STATUS.APPLIED, ITEM_STATUS.PENDING]);
        let stopped: boolean;
        if (applied.length > 0) {
          // Some prices may already have changed: roll them back right away.
          stopped = await transition(sale, SALE_STATUS.ACTIVATING, {
            status: SALE_STATUS.REVERTING,
            endsAt: deps.now(),
            attempts: 0,
            nextAttemptAt: null,
            lastError: `Could not finish starting the sale, rolling back: ${message}`,
          });
        } else {
          stopped = await transition(sale, SALE_STATUS.ACTIVATING, { status: SALE_STATUS.FAILED, attempts, nextAttemptAt: null, lastError: message });
        }
        if (stopped) {
          await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.activation_failed", detail: { message, attempts, reason } });
          logFailure("Sale activation failed");
        }
      } else {
        await transition(sale, SALE_STATUS.ACTIVATING, {
          status: SALE_STATUS.ACTIVATING,
          attempts,
          nextAttemptAt: new Date(deps.now().getTime() + backoffMs(attempts, 15 * 60_000)),
          lastError: message,
        });
        logger.warn("Sale activation will retry", { shop: sale.shop, saleId: sale.id, error: message, attempts });
      }
    }
  }

  /** Clears the "no codes" mark from this sale's variants. A failure keeps the revert retrying. */
  async function allowCodesAgain(sale: SaleRecord, gateway: AdminGateway): Promise<void> {
    const items = await repo.listItems(sale.id, [
      ITEM_STATUS.PENDING,
      ITEM_STATUS.APPLIED,
      ITEM_STATUS.REVERTED,
      ITEM_STATUS.CONFLICT,
      ITEM_STATUS.FAILED,
      ITEM_STATUS.SKIPPED,
    ]);
    // Variants skipped because another sale holds them keep that sale's mark.
    const ids = items.filter((i) => i.message !== BUSY_SKIP_MESSAGE).map((i) => i.variantId);
    const busy = await repo.findBusyVariants(sale.shop, sale.id, ids);
    for (const part of chunk(ids.filter((id) => !busy.has(id)), batchSize)) {
      const live = await gateway.getVariantPrices(part); // deleted variants would fail the whole write
      await renew(sale.shop);
      await gateway.setCodeBlock(part.filter((id) => live.has(id)), false);
    }
  }

  async function revert(sale: SaleRecord): Promise<void> {
    if (sale.status === SALE_STATUS.ACTIVE && !(await transition(sale, SALE_STATUS.ACTIVE, { status: SALE_STATUS.REVERTING }))) {
      return;
    }

    try {
      const gateway = await deps.gateway(sale.shop);
      // PENDING and FAILED items may have been written before a crash, so they
      // are checked against live prices too.
      const items = await repo.listItems(sale.id, [ITEM_STATUS.APPLIED, ITEM_STATUS.PENDING, ITEM_STATUS.FAILED]);
      let stillApplied = 0;
      let restored = 0;
      let conflicts = 0;

      for (const part of chunk(items, batchSize)) {
        const live = await gateway.getVariantPrices(part.map((i) => i.variantId));
        const toRestore: SaleItemRecord[] = [];
        // Edited variants whose "was" price is still the one this sale added: only that price is cleaned up.
        const compareAtCleanup = new Map<string, { item: SaleItemRecord; livePrice: string }>();
        const statusUpdates: { id: string; status: ItemStatus; message: string | null }[] = [];

        for (const item of part) {
          const current = live.get(item.variantId);
          if (!current) {
            statusUpdates.push({ id: item.id, status: ITEM_STATUS.SKIPPED, message: "Variant no longer exists" });
          } else if (moneyEquals(current.price, item.salePrice)) {
            toRestore.push(item);
          } else if (item.status !== ITEM_STATUS.APPLIED && moneyEquals(current.price, item.originalPrice)) {
            statusUpdates.push({ id: item.id, status: ITEM_STATUS.SKIPPED, message: "Price was never changed" });
          } else if (
            moneyEquals(current.price, item.originalPrice) &&
            sameCompareAt(current.compareAtPrice, item.originalCompareAtPrice)
          ) {
            // Already restored (e.g. a crash after the restore but before this status was saved).
            statusUpdates.push({ id: item.id, status: ITEM_STATUS.REVERTED, message: null });
          } else if (
            item.status === ITEM_STATUS.APPLIED &&
            sameCompareAt(current.compareAtPrice, item.saleCompareAtPrice) &&
            !sameCompareAt(item.saleCompareAtPrice, item.originalCompareAtPrice)
          ) {
            compareAtCleanup.set(item.variantId, { item, livePrice: current.price });
          } else {
            statusUpdates.push({
              id: item.id,
              status: ITEM_STATUS.CONFLICT,
              message: `Price was edited during the sale (now ${current.price}); left unchanged`,
            });
          }
        }
        await repo.setItemStatuses(statusUpdates);
        conflicts += statusUpdates.filter((u) => u.status === ITEM_STATUS.CONFLICT).length;

        // Only the compare-at price the sale added goes; `price` is left out of the update, so Shopify keeps
        // whatever the merchant has set, even if they edit it again right now. A failed write leaves the item
        // APPLIED, so the next pass retries it.
        for (const [productId, cleanup] of groupByProduct([...compareAtCleanup.values()].map((c) => c.item))) {
          await renew(sale.shop);
          const result = await gateway.updateVariantPrices(
            productId,
            cleanup.map((item) => ({
              id: item.variantId,
              compareAtPrice: item.originalCompareAtPrice,
            })),
          );
          const byVariant = new Map(cleanup.map((item) => [item.variantId, item]));
          await repo.setItemStatuses(
            result.updated.flatMap((variantId) => {
              const item = byVariant.get(variantId);
              return item
                ? [
                    {
                      id: item.id,
                      status: ITEM_STATUS.CONFLICT,
                      message: `Price was edited during the sale (now ${compareAtCleanup.get(variantId)!.livePrice}); kept. The sale's "was" price was removed`,
                    },
                  ]
                : [];
            }),
          );
          conflicts += result.updated.length;
          stillApplied += cleanup.length - result.updated.length;
        }

        // Failed restores stay APPLIED so the next attempt retries them.
        const { succeeded, failed } = await writePrices(
          sale.shop,
          gateway,
          toRestore,
          (item) => ({ price: item.originalPrice, compareAtPrice: item.originalCompareAtPrice }),
          ITEM_STATUS.REVERTED,
          ITEM_STATUS.APPLIED,
        );
        stillApplied += failed;
        restored += succeeded;
      }

      if (stillApplied > 0) {
        throw new Error(`${stillApplied} variant(s) could not be restored yet`);
      }
      if (sale.blockCodes) await allowCodesAgain(sale, gateway);

      await renew(sale.shop);
      const completed = await transition(sale, SALE_STATUS.REVERTING, {
        status: SALE_STATUS.COMPLETED,
        revertedAt: deps.now(),
        attempts: 0,
        nextAttemptAt: null,
      });
      if (!completed) return;
      // Counts for this pass; conflicts are prices the merchant edited during the sale (left alone).
      await repo.audit({ shop: sale.shop, saleId: sale.id, action: "sale.reverted", detail: { restored, conflicts } });
      logger.info("Sale reverted", { shop: sale.shop, saleId: sale.id, restored, conflicts });
    } catch (error) {
      // Not a failed attempt: the new lease holder carries on from the saved state.
      if (error instanceof LeaseLostError) throw error;
      const attempts = sale.attempts + 1;
      const message = errorMessage(error);
      await transition(sale, SALE_STATUS.REVERTING, {
        status: SALE_STATUS.REVERTING,
        attempts,
        nextAttemptAt: new Date(deps.now().getTime() + backoffMs(attempts, 30 * 60_000)),
        lastError: `Restoring prices, will retry: ${message}`,
      });
      logger.error("Sale revert failed; will retry", { shop: sale.shop, saleId: sale.id, error: message, attempts });
    }
  }

  async function processSale(shop: string, saleId: string): Promise<void> {
    // Re-read under the lease: the sale may have been cancelled or finished.
    const sale = await repo.getSale(shop, saleId);
    if (!sale) return;
    const now = deps.now().getTime();
    if (sale.nextAttemptAt && sale.nextAttemptAt.getTime() > now) return;

    if (sale.status === SALE_STATUS.SCHEDULED && sale.startsAt.getTime() <= now) {
      await activate(sale);
    } else if (sale.status === SALE_STATUS.ACTIVATING) {
      await activate(sale);
    } else if (
      (sale.status === SALE_STATUS.ACTIVE && sale.endsAt.getTime() <= now) ||
      sale.status === SALE_STATUS.REVERTING
    ) {
      await revert(sale);
    }
  }

  /** Processes all due sales once. Safe to call concurrently from many workers. */
  async function tick(limit = 50): Promise<TickResult> {
    const result: TickResult = { processed: 0, skippedLocked: 0, errors: 0 };
    const due = await repo.findDueSales(deps.now(), limit);
    const byShop = new Map<string, string[]>();
    for (const sale of due) {
      byShop.set(sale.shop, [...(byShop.get(sale.shop) ?? []), sale.id]);
    }

    for (const [shop, saleIds] of byShop) {
      if (!(await repo.claimShop(shop, owner, lease(), deps.now()))) {
        result.skippedLocked += saleIds.length;
        continue;
      }
      try {
        for (const [index, saleId] of saleIds.entries()) {
          try {
            await processSale(shop, saleId);
            result.processed += 1;
          } catch (error) {
            if (error instanceof LeaseLostError) {
              // Another worker owns this shop now; leave the rest of its sales to that worker.
              result.skippedLocked += saleIds.length - index;
              logger.warn("Lost shop lease; stopping work on this shop", { shop, saleId });
              break;
            }
            // Only bookkeeping failures land here (e.g. the database is down).
            result.errors += 1;
            logger.error("Unexpected error while processing sale", { shop, saleId, error: errorMessage(error) });
          }
        }
      } finally {
        await repo.releaseShop(shop, owner).catch((error) =>
          logger.error("Failed to release shop lease", { shop, error: errorMessage(error) }),
        );
      }
    }
    return result;
  }

  return { tick, processSale, activate, revert };
}

export type SaleEngine = ReturnType<typeof createSaleEngine>;
