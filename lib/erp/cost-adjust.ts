import "server-only";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { stockBatches, stockMovements, journalEntries, landedCostVouchers, landedCostVoucherLines } from "@/db/schema";
import { round2 } from "@/lib/erp/money";
import { postStockMovement } from "@/lib/erp/inventory";
import { postEntry } from "@/lib/erp/posting";
import { resolveAccountIds } from "@/lib/erp/accounting-config";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const EPS = 1e-6;

/** One item's share of a cost that landed after the goods were received. */
export type CostAdjustLine = {
  itemId: string;
  warehouseId: string;
  /** Quantity the charge was computed on (what this document received/billed). */
  quantity: number;
  /** Signed per-unit amount — negative to take cost back off. */
  perUnit: number;
  /** Signed total for the line (perUnit × quantity, pre-rounded by the caller). */
  amount: number;
};

/** How much of an item is still sitting in a warehouse — the ceiling on what can be revalued. */
export async function onHandQty(tx: Tx, orgId: string, itemId: string, warehouseId: string): Promise<number> {
  const [row] = await tx
    .select({ qty: sql<string>`coalesce(sum(${stockBatches.remainingQuantity}), 0)` })
    .from(stockBatches)
    .where(and(eq(stockBatches.organizationId, orgId), eq(stockBatches.itemId, itemId), eq(stockBatches.warehouseId, warehouseId)));
  return Number(row?.qty ?? 0);
}

/**
 * Apply a cost that arrived AFTER the goods were received — freight/customs on a landed
 * cost voucher, or the gap between a supplier's actual invoice and the purchase order.
 *
 * Only the units still on hand can carry more cost; whatever was already sold was
 * expensed to COGS at the old rate, so its share is booked straight to COGS instead.
 * The inventory share goes through `postStockMovement` (type REVALUE) — never write
 * `stock_batches.unit_cost` directly, or the ledger's balance_value and the GL drift
 * apart and /inventory/valuation stops matching.
 *
 * Returns the split so the caller can build its journal entry: debit inventory (1104)
 * with `toInventory`, COGS (5101) with `toCogs`. Both are signed — a negative
 * adjustment gives negative shares, which the caller posts as credits.
 */
export async function applyCostAdjustment(
  tx: Tx,
  input: { orgId: string; lines: CostAdjustLine[]; refType: string; refId: string; date: Date; reason: string },
): Promise<{ toInventory: number; toCogs: number }> {
  let toInventory = 0;
  let toCogs = 0;

  for (const l of input.lines) {
    if (Math.abs(l.amount) <= EPS) continue;

    const onHand = await onHandQty(tx, input.orgId, l.itemId, l.warehouseId);
    const applyQty = Math.min(onHand, l.quantity);
    const invPart = round2(l.perUnit * applyQty);
    const cogsPart = round2(l.amount - invPart);

    if (Math.abs(invPart) > EPS && onHand > EPS) {
      await postStockMovement(tx, {
        orgId: input.orgId, itemId: l.itemId, warehouseId: l.warehouseId, type: "REVALUE",
        quantity: 0, valueDelta: invPart, date: input.date,
        referenceType: input.refType, referenceId: input.refId, reason: input.reason,
      });
      toInventory = round2(toInventory + invPart);
    } else {
      // Nothing on hand → the whole share is a COGS adjustment.
      toCogs = round2(toCogs + invPart);
    }
    toCogs = round2(toCogs + cogsPart);
  }

  return { toInventory, toCogs };
}

/** Stock rows a landed cost voucher wrote as uplift: its own posting and any recapture. */
export const LANDED_UPLIFT_REFS = ["LANDED_COST", "LANDED_COST_RECAPTURE"];

/**
 * A sale is being CANCELLED (as if it never happened) and its goods are going back on the
 * shelf. If a landed cost voucher was posted AFTER those goods left, the voucher found them
 * gone and expensed their share straight to COGS. Now that the goods are back, that share
 * belongs on them again: move it from COGS (5101) back to inventory (1104), and revalue the
 * stock by the same amount, so inventory and the GL both carry the full landed cost.
 *
 * Per voucher, at most what it actually expensed for this item+warehouse (its amount minus
 * every uplift it already put on stock) can come back — never more. Each recapture is its
 * own movement (referenced to the voucher) and entry (keyed to that movement), so the
 * voucher's own cancel finds and undoes them.
 *
 * Call right AFTER the goods were put back. Returns the total moved back to inventory.
 */
export async function recaptureLandedCost(
  tx: Tx,
  input: { orgId: string; itemId: string; warehouseId: string; quantity: number; soldAt: Date; date: Date; userId: string; reason: string },
): Promise<number> {
  if (input.quantity <= EPS) return 0;
  const vouchers = await tx.selectDistinct({ id: landedCostVouchers.id, number: landedCostVouchers.number })
    .from(landedCostVoucherLines)
    .innerJoin(landedCostVouchers, eq(landedCostVouchers.id, landedCostVoucherLines.voucherId))
    .innerJoin(journalEntries, and(
      eq(journalEntries.organizationId, input.orgId), eq(journalEntries.sourceType, "LANDED_COST"),
      eq(journalEntries.sourceId, landedCostVouchers.id), eq(journalEntries.status, "POSTED")))
    .where(and(
      eq(landedCostVouchers.organizationId, input.orgId), eq(landedCostVouchers.status, "POSTED"),
      eq(landedCostVoucherLines.itemId, input.itemId), eq(landedCostVoucherLines.warehouseId, input.warehouseId),
      gt(journalEntries.createdAt, input.soldAt)));
  if (!vouchers.length) return 0;

  const A = await resolveAccountIds(input.orgId, ["1104", "5101"], tx);
  if (!A["1104"] || !A["5101"]) return 0;

  let total = 0;
  for (const v of vouchers) {
    const [share] = await tx.select({
      amount: sql<string>`coalesce(sum(${landedCostVoucherLines.allocatedAmount}), 0)`,
      qty: sql<string>`coalesce(sum(${landedCostVoucherLines.quantity}), 0)`,
    }).from(landedCostVoucherLines).where(and(
      eq(landedCostVoucherLines.voucherId, v.id),
      eq(landedCostVoucherLines.itemId, input.itemId), eq(landedCostVoucherLines.warehouseId, input.warehouseId)));
    const amount = Number(share?.amount ?? 0), qty = Number(share?.qty ?? 0);
    if (amount <= 0.004 || qty <= EPS) continue;

    const [onStock] = await tx.select({ v: sql<string>`coalesce(sum(${stockMovements.totalCost}), 0)` })
      .from(stockMovements).where(and(
        eq(stockMovements.organizationId, input.orgId), eq(stockMovements.referenceId, v.id),
        inArray(stockMovements.referenceType, LANDED_UPLIFT_REFS), eq(stockMovements.type, "REVALUE"),
        eq(stockMovements.itemId, input.itemId), eq(stockMovements.warehouseId, input.warehouseId)));
    const expensed = round2(amount - Number(onStock?.v ?? 0));
    const back = round2(Math.min(expensed, (amount / qty) * input.quantity));
    if (back < 0.01) continue;

    const r = await postStockMovement(tx, {
      orgId: input.orgId, itemId: input.itemId, warehouseId: input.warehouseId, type: "REVALUE",
      quantity: 0, valueDelta: back, date: input.date,
      referenceType: "LANDED_COST_RECAPTURE", referenceId: v.id,
      reason: `${input.reason} — إرجاع تكاليف استيراد ${v.number} للمخزون`,
    });
    await postEntry(tx, {
      orgId: input.orgId, date: input.date, sourceType: "LANDED_COST_RECAPTURE", sourceId: r.movementId,
      description: `إرجاع تكاليف استيراد ${v.number} من تكلفة المبيعات للمخزون — ${input.reason}`,
      journalType: "PURCHASE", userId: input.userId,
      lines: [
        { accountId: A["1104"], debit: back, credit: 0 },
        { accountId: A["5101"], debit: 0, credit: back },
      ],
    });
    total = round2(total + back);
  }
  return total;
}
