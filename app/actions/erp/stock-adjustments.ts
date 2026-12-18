"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { and, eq, gte, ilike, isNull, lte } from "drizzle-orm";
import { db } from "@/lib/db";
import { stockAdjustments, stockAdjustmentLines, stockMovements, journalEntries } from "@/db/schema";
import { currentStock } from "@/lib/erp/inventory";
import { cancellationDate, postEntry, reverseEntry } from "@/lib/erp/posting";
import { resolveAccountIds } from "@/lib/erp/accounting-config";
import { round2 } from "@/lib/erp/money";
import { movementBatches, putBackOutbound, takeBackInbound } from "@/lib/erp/stock-reversal";
import { approvalGate, cancelApprovals } from "@/lib/erp/approvals";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { bulkOp, type BulkOpResult } from "@/lib/erp/bulk-delete";
import { createAdjustment, confirmAdjustment, updateAdjustmentLines } from "@/lib/erp/inventory-writes";
import { recordAudit, tryRecordAudit } from "@/lib/erp/audit";

export type SaveAdjustmentState = ActionState & { id?: string; number?: string };

/** Create a multi-line stock adjustment as a DRAFT document (auth wrapper over the shared core). */
export async function createStockAdjustmentAction(input: unknown): Promise<SaveAdjustmentState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const r = await createAdjustment(auth.orgId, auth.userId, input);
    if ("error" in r) return { error: r.error };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "STOCK_ADJUSTMENT", entityId: r.id, summary: "إنشاء تسوية مخزون (مسودة)" });
    revalidatePath("/inventory/adjustments");
    return { ok: true, id: r.id, number: r.number };
  });
}

/**
 * What confirming would take off the books, at today's average cost — the figure the
 * write-off approval is about. Same delta rule confirmAdjustment posts with ("set" counts
 * against the current balance, otherwise the entered value is the delta).
 */
async function adjustmentWriteOff(orgId: string, id: string): Promise<number> {
  const lines = await db.select({ itemId: stockAdjustmentLines.itemId, warehouseId: stockAdjustmentLines.warehouseId, mode: stockAdjustmentLines.mode, entered: stockAdjustmentLines.enteredValue })
    .from(stockAdjustmentLines).where(eq(stockAdjustmentLines.stockAdjustmentId, id));
  let out = 0;
  for (const ln of lines) {
    const cur = await currentStock(orgId, ln.itemId, ln.warehouseId);
    const delta = ln.mode === "set" ? Number(ln.entered) - cur.quantity : Number(ln.entered);
    if (delta < 0) out += -delta * cur.avgCost;
  }
  return Math.round(out * 100) / 100;
}

/** Confirm (post) a DRAFT adjustment — books the ADJ stock movements + one netting journal entry. */
export async function confirmStockAdjustmentAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [adj] = await db.select({ number: stockAdjustments.number, status: stockAdjustments.status }).from(stockAdjustments)
      .where(and(eq(stockAdjustments.id, id), eq(stockAdjustments.organizationId, auth.orgId))).limit(1);
    if (adj?.status === "DRAFT") {
      const writeOff = await adjustmentWriteOff(auth.orgId, id);
      const gate = await approvalGate({ ...auth, entityId: id, entityNumber: adj.number, amount: writeOff, facts: { docType: "STOCK_ADJUSTMENT", writeOff } });
      if ("error" in gate) return { error: gate.error };
    }
    const r = await confirmAdjustment(auth.orgId, auth.userId, id);
    if ("error" in r) return { error: r.error };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CONFIRM", entityType: "STOCK_ADJUSTMENT", entityId: id, summary: "تأكيد وترحيل تسوية مخزون" });
    revalidatePath("/inventory/adjustments");
    revalidatePath("/inventory/stock");
    revalidatePath("/inventory/ledger");
    revalidatePath("/accounting/journal");
    return { ok: true };
  });
}

/**
 * Cancel a POSTED adjustment: take a surplus back out (from the lots it created when
 * they're still there) and put a shortage back into the lots it came from. The GL
 * follows the stock exactly: when the stock comes back at the same value the original
 * entry is reversed; if lot costs moved since (landed costs), a contra entry at the
 * actual values is booked instead, so GL 1104 keeps matching the stock ledger.
 */
export async function cancelStockAdjustmentAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [adj] = await db.select().from(stockAdjustments)
      .where(and(eq(stockAdjustments.id, id), eq(stockAdjustments.organizationId, auth.orgId))).limit(1);
    if (!adj) return { error: "التسوية غير موجودة" };
    if (adj.status === "DRAFT") return { error: "المسودة تُحذف مباشرة — لا تحتاج إلغاء" };
    if (adj.status === "CANCELLED") return { error: "التسوية ملغية بالفعل" };
    const A = await resolveAccountIds(auth.orgId, ["1104", "4201", "5301"]);
    if (!A["1104"] || !A["4201"] || !A["5301"]) return { error: "حسابات تسويات المخزون غير مكتملة (1104/4201/5301)." };

    const reason = `إلغاء تسوية مخزون ${adj.number}`;
    try {
      await db.transaction(async (tx) => {
        const [claimed] = await tx.update(stockAdjustments).set({ status: "CANCELLED" })
          .where(and(eq(stockAdjustments.id, adj.id), eq(stockAdjustments.status, "POSTED")))
          .returning({ id: stockAdjustments.id });
        if (!claimed) throw new Error("التسوية ملغية بالفعل");
        const d = await cancellationDate(tx, auth.orgId, adj.date);

        const moves = await tx.select({ id: stockMovements.id, itemId: stockMovements.itemId, warehouseId: stockMovements.warehouseId, quantity: stockMovements.quantity, totalCost: stockMovements.totalCost, unitCost: stockMovements.unitCost })
          .from(stockMovements)
          .where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "ADJUSTMENT"), eq(stockMovements.referenceId, adj.id)));

        let surplusBack = 0; // value taken back out (undoing a surplus)
        let deficitBack = 0; // value put back in (undoing a shortage)
        let surplusOrig = 0;
        let deficitOrig = 0;
        for (const m of moves) {
          const batches = await movementBatches(tx, [m.id]);
          const signed = batches.reduce((s, b) => s + b.quantity, 0);
          const qty = Number(m.quantity);
          if (signed >= 0) {
            surplusOrig += Number(m.totalCost);
            const r = await takeBackInbound(tx, {
              orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId, quantity: qty,
              pinned: batches.filter((b) => b.quantity > 0), originalValue: Number(m.totalCost), date: d,
              referenceType: "ADJUSTMENT_REVERSE", referenceId: adj.id, reason,
            });
            surplusBack += r.removed;
          } else {
            deficitOrig += Number(m.totalCost);
            const r = await putBackOutbound(tx, {
              orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId, quantity: qty, unitCost: Number(m.unitCost),
              pinned: batches.filter((b) => b.quantity < 0).map((b) => ({ batchId: b.batchId, quantity: -b.quantity })),
              originalValue: Number(m.totalCost), date: d,
              referenceType: "ADJUSTMENT_REVERSE", referenceId: adj.id, reason,
            });
            deficitBack += r.restored;
          }
        }

        const [orig] = await tx.select({ id: journalEntries.id }).from(journalEntries)
          .where(and(eq(journalEntries.organizationId, auth.orgId), eq(journalEntries.sourceType, "STOCK_ADJUSTMENT"), eq(journalEntries.sourceId, adj.id), eq(journalEntries.status, "POSTED"), isNull(journalEntries.reversedById)))
          .limit(1);
        const same = Math.abs(surplusBack - surplusOrig) < 0.01 && Math.abs(deficitBack - deficitOrig) < 0.01;
        if (orig && same) {
          await reverseEntry(tx, { orgId: auth.orgId, entryId: orig.id, date: d, userId: auth.userId, reason });
        } else if (surplusBack > 0 || deficitBack > 0) {
          const net = round2(deficitBack - surplusBack);
          const lines: { accountId: string; debit: number; credit: number; description: string }[] = [];
          if (net > 0) lines.push({ accountId: A["1104"], debit: net, credit: 0, description: reason });
          else if (net < 0) lines.push({ accountId: A["1104"], debit: 0, credit: -net, description: reason });
          if (surplusBack > 0) lines.push({ accountId: A["4201"], debit: round2(surplusBack), credit: 0, description: "عكس فائض المخزون" });
          if (deficitBack > 0) lines.push({ accountId: A["5301"], debit: 0, credit: round2(deficitBack), description: "عكس عجز المخزون" });
          await postEntry(tx, {
            orgId: auth.orgId, date: d, sourceType: "STOCK_ADJUSTMENT_CANCEL", sourceId: adj.id,
            description: reason, journalType: "GENERAL", userId: auth.userId, lines,
          });
        }
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "STOCK_ADJUSTMENT", entityId: adj.id, entityNumber: adj.number, summary: `${reason} وعكس أثرها على المخزون والحسابات` });
      });
      revalidatePath("/inventory/adjustments");
      revalidatePath(`/inventory/adjustments/${encodeURIComponent(adj.number)}`);
      revalidatePath("/inventory/stock");
      revalidatePath("/inventory/ledger");
      revalidatePath("/accounting/journal");
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء التسوية" };
    }
  });
}

/** Delete a DRAFT adjustment (cascade removes its lines). Posted are immutable. */
export async function deleteStockAdjustmentAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [adj] = await db.select({ status: stockAdjustments.status }).from(stockAdjustments)
      .where(and(eq(stockAdjustments.id, id), eq(stockAdjustments.organizationId, auth.orgId))).limit(1);
    if (!adj) return { error: "التسوية غير موجودة" };
    if (adj.status !== "DRAFT") return { error: "لا يمكن حذف تسوية مُرحّلة" };

    await db.delete(stockAdjustments).where(and(eq(stockAdjustments.id, id), eq(stockAdjustments.organizationId, auth.orgId)));
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "DELETE", entityType: "STOCK_ADJUSTMENT", entityId: id, summary: "حذف تسوية مخزون (مسودة)" });
    await cancelApprovals(auth.orgId, "STOCK_ADJUSTMENT", id);
    revalidatePath("/inventory/adjustments");
    return { ok: true };
  });
}

/** Mirrors the list page's filters — the "select all pages" path re-derives the
 *  ids from these SERVER-SIDE so the client never ships thousands of ids. */
export type AdjustmentsFilter = { q?: string; status?: string; from?: string; to?: string };

async function matchingAdjustmentIds(orgId: string, f: AdjustmentsFilter): Promise<string[]> {
  const conds = [eq(stockAdjustments.organizationId, orgId)];
  if (f.q) conds.push(ilike(stockAdjustments.number, `%${f.q}%`));
  if (f.status) conds.push(eq(stockAdjustments.status, f.status));
  if (f.from) conds.push(gte(stockAdjustments.date, new Date(f.from)));
  if (f.to) conds.push(lte(stockAdjustments.date, new Date(f.to + "T23:59:59")));
  return (await db.select({ id: stockAdjustments.id }).from(stockAdjustments).where(and(...conds))).map((r) => r.id);
}

/** Bulk confirm(post)/delete DRAFT stock adjustments; ineligible rows skipped.
 *  When `all` is set the ids are re-derived server-side from the filter, then
 *  the same per-row guarded loop runs (confirm posts real stock+journal work). */
export async function bulkStockAdjustmentsAction(op: "confirm" | "delete", ids: string[], all?: AdjustmentsFilter): Promise<BulkOpResult> {
  if (all) {
    const auth = await authorizeErp(op === "confirm" ? "inventory.confirm" : "inventory.create");
    if ("error" in auth) return { ok: false, error: auth.error };
    // Same fix as journal.ts: authorizeErp's scope is closed here, so the lookup has
    // to open its own or RLS hands back an empty list.
    ids = await withOrgScope(auth.orgId, false, () => matchingAdjustmentIds(auth.orgId, all));
  }
  return bulkOp(ids, op === "confirm" ? confirmStockAdjustmentAction : deleteStockAdjustmentAction);
}

/** Save the operator's counted quantities/costs on a DRAFT adjustment (جرد edit). */
export async function updateStockAdjustmentAction(id: string, input: unknown): Promise<ActionState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const r = await updateAdjustmentLines(auth.orgId, auth.userId, id, input);
    if ("error" in r) return { error: r.error };
    revalidatePath("/inventory/adjustments");
    revalidatePath(`/inventory/adjustments/${r.number}`);
    return { ok: true };
  });
}
