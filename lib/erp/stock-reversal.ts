import { and, eq, inArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { items, stockBatches, stockMovementBatches } from "@/db/schema";
import { postStockMovement, currentStock, type StockResult } from "@/lib/erp/inventory";
import { round2 } from "@/lib/erp/money";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

const EPS = 1e-6;

/** Batch quantities a movement touched, signed (+ in, − out). */
export async function movementBatches(tx: Tx, movementIds: string[]): Promise<{ batchId: string; quantity: number }[]> {
  if (!movementIds.length) return [];
  const rows = await tx.select({ batchId: stockMovementBatches.batchId, quantity: stockMovementBatches.quantity })
    .from(stockMovementBatches).where(inArray(stockMovementBatches.movementId, movementIds));
  return rows.map((r) => ({ batchId: r.batchId, quantity: Number(r.quantity) }));
}

async function itemName(tx: Tx, itemId: string): Promise<string> {
  const [it] = await tx.select({ name: items.nameAr, code: items.code }).from(items).where(eq(items.id, itemId)).limit(1);
  return it ? `${it.name ?? ""} (${it.code})`.trim() : itemId;
}

/**
 * Take back goods a document brought IN — the first leg of cancelling a receipt-like
 * movement. Pinned to the exact lots it created when they still hold the quantity
 * (so a later sale of OTHER lots isn't disturbed), FEFO otherwise. Refuses, naming the
 * item, when the goods have already left the warehouse.
 */
export async function takeBackInbound(tx: Tx, input: {
  orgId: string; itemId: string; warehouseId: string; quantity: number;
  pinned: { batchId: string; quantity: number }[];
  /** What the goods were worth when they came in. Lots merge (a new intake joins an
   *  existing lot at a blended cost), so taking them back at today's lot cost can remove
   *  far more — or less — than was added. The gap is handed back to the stock that
   *  stays, so the undo removes exactly what the document added. */
  originalValue?: number;
  date: Date; referenceType: string; referenceId: string; reason: string;
}): Promise<{ result: StockResult; removed: number }> {
  let allocations: { batchId: string; quantity: number }[] | undefined;
  const pins = input.pinned.filter((p) => p.quantity > EPS);
  const pinnedQty = pins.reduce((s, p) => s + p.quantity, 0);
  if (pins.length && Math.abs(pinnedQty - input.quantity) < EPS) {
    const lots = await tx.select({ id: stockBatches.id, rem: stockBatches.remainingQuantity }).from(stockBatches)
      .where(and(eq(stockBatches.organizationId, input.orgId), inArray(stockBatches.id, pins.map((p) => p.batchId))));
    const rem = new Map(lots.map((l) => [l.id, Number(l.rem)]));
    if (pins.every((p) => (rem.get(p.batchId) ?? 0) + EPS >= p.quantity)) allocations = pins;
  }
  let result: StockResult;
  try {
    result = await postStockMovement(tx, {
      orgId: input.orgId, itemId: input.itemId, warehouseId: input.warehouseId, type: "OUT",
      quantity: input.quantity, date: input.date, allocations,
      referenceType: input.referenceType, referenceId: input.referenceId, reason: input.reason,
    });
  } catch (e) {
    if (e instanceof Error && e.message.includes("غير متاحة")) {
      throw new Error(`لا يمكن الإلغاء — الصنف «${await itemName(tx, input.itemId)}» اتصرف بعد المستند (المتاح أقل من ${input.quantity}). ألغِ المستندات اللي صرفته أولاً.`);
    }
    throw e;
  }
  let removed = result.totalCost;
  if (input.originalValue != null) {
    const gap = round2(result.totalCost - input.originalValue);
    if (Math.abs(gap) >= 0.01) {
      const left = await currentStock(input.orgId, input.itemId, input.warehouseId, tx);
      if (left.quantity > EPS && left.value + gap > -EPS) {
        await postStockMovement(tx, {
          orgId: input.orgId, itemId: input.itemId, warehouseId: input.warehouseId, type: "REVALUE",
          quantity: 0, valueDelta: gap, date: input.date,
          referenceType: input.referenceType, referenceId: input.referenceId, reason: input.reason,
        });
        removed = round2(input.originalValue);
      }
    }
  }
  return { result, removed };
}

/**
 * Put back goods a document took OUT — into the exact lots they left, and at exactly the
 * value they left with. A lot revalued since (landed costs) would otherwise come back at
 * its new cost, and the reversed COGS/write-off entry would no longer match the stock.
 */
export async function putBackOutbound(tx: Tx, input: {
  orgId: string; itemId: string; warehouseId: string; quantity: number; unitCost: number;
  pinned: { batchId: string; quantity: number }[];
  originalValue: number;
  date: Date; referenceType: string; referenceId: string; reason: string;
}): Promise<{ result: StockResult; restored: number }> {
  const result = await postStockMovement(tx, {
    orgId: input.orgId, itemId: input.itemId, warehouseId: input.warehouseId, type: "IN",
    quantity: input.quantity, unitCost: input.unitCost, date: input.date,
    allocations: input.pinned.length ? input.pinned : undefined,
    referenceType: input.referenceType, referenceId: input.referenceId, reason: input.reason,
  });
  const gap = round2(input.originalValue - result.totalCost);
  if (Math.abs(gap) >= 0.01 && result.balanceValue + gap > -EPS) {
    await postStockMovement(tx, {
      orgId: input.orgId, itemId: input.itemId, warehouseId: input.warehouseId, type: "REVALUE",
      quantity: 0, valueDelta: gap, date: input.date,
      referenceType: input.referenceType, referenceId: input.referenceId, reason: input.reason,
    });
    return { result, restored: round2(input.originalValue) };
  }
  return { result, restored: result.totalCost };
}
