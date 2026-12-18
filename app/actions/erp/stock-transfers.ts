"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { and, asc, eq, gte, ilike, inArray, lte } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import { stockTransfers, stockTransferLines, stockMovements, warehouses } from "@/db/schema";
import { cancellationDate } from "@/lib/erp/posting";
import { movementBatches, takeBackInbound } from "@/lib/erp/stock-reversal";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { bulkOp, type BulkOpResult } from "@/lib/erp/bulk-delete";
import { postStockMovement } from "@/lib/erp/inventory";
import { recordAudit, tryRecordAudit } from "@/lib/erp/audit";

export type SaveTransferState = ActionState & { id?: string; number?: string };

const lineSchema = z.object({
  itemId: z.string().min(1, "اختر الصنف"),
  fromWarehouseId: z.string().min(1, "اختر المستودع المصدر"),
  toWarehouseId: z.string().min(1, "اختر المستودع الوجهة"),
  quantity: z.coerce.number().positive("الكمية يجب أن تكون أكبر من صفر"),
});
const schema = z.object({
  date: z.string().min(1, "التاريخ مطلوب"),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1, "أضف بنداً واحداً على الأقل"),
});

/**
 * Create a warehouse transfer as a DRAFT — header + lines only (each line moves
 * one item from its own source to its own destination warehouse). No stock moves
 * until it is confirmed.
 */
export async function createStockTransferAction(input: unknown): Promise<SaveTransferState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { date, notes, lines } = parsed.data;

    const whIds = [...new Set(lines.flatMap((l) => [l.fromWarehouseId, l.toWarehouseId]))];
    const whs = await db.select({ id: warehouses.id }).from(warehouses)
      .where(and(eq(warehouses.organizationId, auth.orgId), inArray(warehouses.id, whIds)));
    const valid = new Set(whs.map((w) => w.id));
    for (const l of lines) {
      if (!valid.has(l.fromWarehouseId) || !valid.has(l.toWarehouseId)) return { error: "مستودع غير صالح" };
      if (l.fromWarehouseId === l.toWarehouseId) return { error: "المستودع المصدر والوجهة متماثلان في أحد الأصناف" };
    }

    const d = new Date(date);
    const number = await nextDocumentNumber(db, auth.orgId, "TR", d.getFullYear());

    try {
      const created = await db.transaction(async (tx) => {
        const [tr] = await tx.insert(stockTransfers).values({
          organizationId: auth.orgId, number, date: d, status: "DRAFT", notes: notes || null,
        }).returning({ id: stockTransfers.id });
        await tx.insert(stockTransferLines).values(lines.map((l) => ({
          stockTransferId: tr.id, itemId: l.itemId,
          fromWarehouseId: l.fromWarehouseId, toWarehouseId: l.toWarehouseId, quantity: String(l.quantity),
        })));
        return { id: tr.id, number };
      });

      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "STOCK_TRANSFER", entityId: created.id, entityNumber: number, summary: `إنشاء تحويل مخزني ${number} (${lines.length} صنف، مسودة)`, metadata: { lines: lines.length } });
      revalidatePath("/inventory/transfers");
      return { ok: true, id: created.id, number: created.number };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ التحويل" };
    }
  });
}

/** Edit a DRAFT transfer in place: replace its lines + header, keep the number.
 *  Only DRAFT is editable (no stock moved yet). */
export async function updateStockTransferAction(id: string, input: unknown): Promise<SaveTransferState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { date, notes, lines } = parsed.data;

    const [existing] = await db.select({ status: stockTransfers.status, number: stockTransfers.number }).from(stockTransfers)
      .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId))).limit(1);
    if (!existing) return { error: "التحويل غير موجود" };
    if (existing.status !== "DRAFT") return { error: "لا يمكن تعديل تحويل مُرحّل" };

    const whIds = [...new Set(lines.flatMap((l) => [l.fromWarehouseId, l.toWarehouseId]))];
    const whs = await db.select({ id: warehouses.id }).from(warehouses)
      .where(and(eq(warehouses.organizationId, auth.orgId), inArray(warehouses.id, whIds)));
    const valid = new Set(whs.map((w) => w.id));
    for (const l of lines) {
      if (!valid.has(l.fromWarehouseId) || !valid.has(l.toWarehouseId)) return { error: "مستودع غير صالح" };
      if (l.fromWarehouseId === l.toWarehouseId) return { error: "المستودع المصدر والوجهة متماثلان في أحد الأصناف" };
    }

    try {
      await db.transaction(async (tx) => {
        // Re-check the status under a row lock: confirm claims the same row, so whoever
        // gets here second sees POSTED and aborts instead of rewriting the lines behind
        // stock movements that were already posted from them.
        const [live] = await tx.select({ status: stockTransfers.status }).from(stockTransfers)
          .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId))).limit(1).for("update");
        if (live?.status !== "DRAFT") throw new Error("لا يمكن تعديل تحويل مُرحّل");
        await tx.update(stockTransfers).set({ date: new Date(date), notes: notes || null, updatedAt: new Date() })
          .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId)));
        await tx.delete(stockTransferLines).where(eq(stockTransferLines.stockTransferId, id));
        await tx.insert(stockTransferLines).values(lines.map((l) => ({
          stockTransferId: id, itemId: l.itemId, fromWarehouseId: l.fromWarehouseId, toWarehouseId: l.toWarehouseId, quantity: String(l.quantity),
        })));
      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "STOCK_TRANSFER", entityId: id, entityNumber: existing.number, summary: `تعديل تحويل مخزني ${existing.number} (مسودة)`, metadata: { lines: lines.length } });
      revalidatePath("/inventory/transfers");
      revalidatePath(`/inventory/transfers/${existing.number}`);
      return { ok: true, id, number: existing.number };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ التعديل" };
    }
  });
}

/**
 * Confirm (post) a DRAFT transfer: per line OUT from its source at WAC, IN to its
 * destination at the same unit cost. Total inventory value is unchanged, so no
 * journal entry is posted. Sets status = POSTED.
 */
export async function confirmStockTransferAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [tr] = await db.select().from(stockTransfers)
      .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId))).limit(1);
    if (!tr) return { error: "التحويل غير موجود" };
    if (tr.status !== "DRAFT") return { error: "التحويل مُرحّل بالفعل" };

    let lineCount = 0;
    try {
      await db.transaction(async (tx) => {
        // Claim the transfer before moving any stock. The status check above runs
        // outside the transaction, so two concurrent confirms both pass it; every
        // other document survives that race only because postEntry's unique
        // (org, source_type, source_id) index makes the second one fail. A transfer
        // posts no journal entry, so nothing would catch it — a double-confirm would
        // run both legs twice and conjure stock (source −10, destination +20).
        // This conditional UPDATE takes the row lock: the loser matches 0 rows and
        // rolls back.
        const [claimed] = await tx.update(stockTransfers).set({ status: "POSTED" })
          .where(and(eq(stockTransfers.id, tr.id), eq(stockTransfers.status, "DRAFT")))
          .returning({ id: stockTransfers.id, number: stockTransfers.number, date: stockTransfers.date,
            fromWarehouseId: stockTransfers.fromWarehouseId, toWarehouseId: stockTransfers.toWarehouseId });
        if (!claimed) throw new Error("ALREADY_POSTED");

        // Header AND lines are read only after the claim holds the row lock, so a
        // concurrent draft edit either finished before it (we post the new lines) or
        // is still blocked on it (and will then find the transfer POSTED and abort).
        const ls = await tx.select().from(stockTransferLines).where(eq(stockTransferLines.stockTransferId, id));
        if (ls.length === 0) throw new Error("لا توجد بنود في التحويل");
        lineCount = ls.length;
        const d = claimed.date instanceof Date ? claimed.date : new Date(claimed.date);

        for (const l of ls) {
          const from = l.fromWarehouseId ?? claimed.fromWarehouseId;
          const to = l.toWarehouseId ?? claimed.toWarehouseId;
          if (!from || !to) throw new Error("مستودع غير محدد لأحد الأصناف");
          const qty = Number(l.quantity);
          const out = await postStockMovement(tx, {
            orgId: auth.orgId, itemId: l.itemId, warehouseId: from, type: "OUT",
            quantity: qty, date: d, referenceType: "TRANSFER", referenceId: tr.id, reason: `تحويل ${claimed.number}`,
          });
          // Carry each consumed lot's batch/expiry to the destination warehouse
          // (one IN per source allocation) — value-neutral (same unit cost).
          for (const a of out.batchAllocations) {
            await postStockMovement(tx, {
              orgId: auth.orgId, itemId: l.itemId, warehouseId: to, type: "IN",
              quantity: Math.abs(a.quantity), unitCost: a.unitCost, date: d,
              batchNo: a.batchNo, expiryDate: a.expiryDate,
              referenceType: "TRANSFER", referenceId: tr.id, reason: `تحويل ${claimed.number}`,
            });
          }
        }
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CONFIRM", entityType: "STOCK_TRANSFER", entityId: tr.id, entityNumber: claimed.number, summary: `تأكيد وترحيل تحويل مخزني ${claimed.number}`, metadata: { lines: lineCount } });
      });

      revalidatePath("/inventory/transfers");
      revalidatePath(`/inventory/transfers/${tr.number}`);
      revalidatePath("/inventory/stock");
      revalidatePath("/inventory/ledger");
      return { ok: true };
    } catch (e) {
      const msg = e instanceof Error ? e.message : "";
      if (msg === "ALREADY_POSTED") return { error: "التحويل مُرحّل بالفعل" };
      return { error: msg || "تعذّر ترحيل التحويل" };
    }
  });
}

/**
 * Cancel a POSTED transfer: move the goods back from the destination to the source,
 * from the exact lots the transfer created when they're still there. Value-neutral —
 * each lot comes back at the cost it left with, so the GL never moves. Refuses when
 * the goods were already sold/used at the destination.
 */
export async function cancelStockTransferAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [tr] = await db.select().from(stockTransfers)
      .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId))).limit(1);
    if (!tr) return { error: "التحويل غير موجود" };
    if (tr.status === "DRAFT") return { error: "المسودة تُحذف مباشرة — لا تحتاج إلغاء" };
    if (tr.status === "CANCELLED") return { error: "التحويل ملغي بالفعل" };

    const reason = `إلغاء تحويل ${tr.number}`;
    try {
      await db.transaction(async (tx) => {
        const [claimed] = await tx.update(stockTransfers).set({ status: "CANCELLED" })
          .where(and(eq(stockTransfers.id, tr.id), eq(stockTransfers.status, "POSTED")))
          .returning({ id: stockTransfers.id });
        if (!claimed) throw new Error("التحويل ملغي بالفعل");
        const d = await cancellationDate(tx, auth.orgId, tr.date);

        const moves = await tx.select({ id: stockMovements.id, type: stockMovements.type, itemId: stockMovements.itemId, warehouseId: stockMovements.warehouseId, quantity: stockMovements.quantity, totalCost: stockMovements.totalCost })
          .from(stockMovements)
          .where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "TRANSFER"), eq(stockMovements.referenceId, tr.id)))
          .orderBy(asc(stockMovements.createdAt), asc(stockMovements.number));

        // Pair each OUT (source) with the INs (destination) that followed it — confirm
        // posts them in that order, one OUT then one IN per consumed lot.
        type Leg = { itemId: string; from: string; to: string; qty: number; value: number; inIds: string[] };
        const legs: Leg[] = [];
        for (const m of moves) {
          if (m.type === "OUT") legs.push({ itemId: m.itemId, from: m.warehouseId, to: "", qty: Number(m.quantity), value: 0, inIds: [] });
          else if (m.type === "IN") {
            const leg = legs[legs.length - 1];
            if (!leg || leg.itemId !== m.itemId) throw new Error("تعذّر قراءة حركات التحويل");
            leg.to = m.warehouseId;
            leg.inIds.push(m.id);
            leg.value += Number(m.totalCost);
          }
        }

        for (const leg of legs) {
          if (!leg.to) continue;
          const pinned = (await movementBatches(tx, leg.inIds)).filter((b) => b.quantity > 0);
          const back = await takeBackInbound(tx, {
            orgId: auth.orgId, itemId: leg.itemId, warehouseId: leg.to, quantity: leg.qty, pinned, originalValue: leg.value, date: d,
            referenceType: "TRANSFER_REVERSE", referenceId: tr.id, reason,
          });
          // Back into the source with exactly the value the destination gave up — a
          // transfer never touches the GL, so the two legs must net to zero.
          let putBack = 0;
          for (const a of back.result.batchAllocations) {
            const r = await postStockMovement(tx, {
              orgId: auth.orgId, itemId: leg.itemId, warehouseId: leg.from, type: "IN",
              quantity: Math.abs(a.quantity), unitCost: a.unitCost, date: d,
              batchNo: a.batchNo, expiryDate: a.expiryDate,
              referenceType: "TRANSFER_REVERSE", referenceId: tr.id, reason,
            });
            putBack += r.totalCost;
          }
          const gap = Math.round((back.removed - putBack) * 100) / 100;
          if (Math.abs(gap) >= 0.01) {
            await postStockMovement(tx, {
              orgId: auth.orgId, itemId: leg.itemId, warehouseId: leg.from, type: "REVALUE",
              quantity: 0, valueDelta: gap, date: d,
              referenceType: "TRANSFER_REVERSE", referenceId: tr.id, reason,
            });
          }
        }
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "STOCK_TRANSFER", entityId: tr.id, entityNumber: tr.number, summary: `${reason} وإرجاع البضاعة للمخزن المصدر` });
      });
      revalidatePath("/inventory/transfers");
      revalidatePath(`/inventory/transfers/${encodeURIComponent(tr.number)}`);
      revalidatePath("/inventory/stock");
      revalidatePath("/inventory/ledger");
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء التحويل" };
    }
  });
}

/** Delete a DRAFT transfer (cascade removes its lines). Posted are immutable. */
export async function deleteStockTransferAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [tr] = await db.select({ status: stockTransfers.status }).from(stockTransfers)
      .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId))).limit(1);
    if (!tr) return { error: "التحويل غير موجود" };
    if (tr.status !== "DRAFT") return { error: "لا يمكن حذف تحويل مُرحّل" };

    const gone = await db.delete(stockTransfers)
      .where(and(eq(stockTransfers.id, id), eq(stockTransfers.organizationId, auth.orgId), eq(stockTransfers.status, "DRAFT")))
      .returning({ id: stockTransfers.id });
    if (!gone.length) return { error: "لا يمكن حذف تحويل مُرحّل" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "DELETE", entityType: "STOCK_TRANSFER", entityId: id, summary: "حذف تحويل مخزني (مسودة)" });
    revalidatePath("/inventory/transfers");
    return { ok: true };
  });
}

/** Mirrors the list page's filters — the "select all pages" path re-derives the
 *  ids from these SERVER-SIDE so the client never ships thousands of ids. */
export type TransfersFilter = { q?: string; status?: string; from?: string; to?: string };

async function matchingTransferIds(orgId: string, f: TransfersFilter): Promise<string[]> {
  const conds = [eq(stockTransfers.organizationId, orgId)];
  if (f.q) conds.push(ilike(stockTransfers.number, `%${f.q}%`));
  if (f.status) conds.push(eq(stockTransfers.status, f.status));
  if (f.from) conds.push(gte(stockTransfers.date, new Date(f.from)));
  if (f.to) conds.push(lte(stockTransfers.date, new Date(f.to + "T23:59:59")));
  return (await db.select({ id: stockTransfers.id }).from(stockTransfers).where(and(...conds))).map((r) => r.id);
}

/** Bulk confirm(post)/delete DRAFT stock transfers; ineligible rows skipped.
 *  When `all` is passed, ids are re-derived server-side from the filter. */
export async function bulkStockTransfersAction(op: "confirm" | "delete", ids: string[], all?: TransfersFilter): Promise<BulkOpResult> {
  if (all) {
    const auth = await authorizeErp(op === "confirm" ? "inventory.confirm" : "inventory.create");
    if ("error" in auth) return { ok: false, error: auth.error };
    ids = await withOrgScope(auth.orgId, false, () => matchingTransferIds(auth.orgId, all));
  }
  // ponytail: per-row loop even for "all pages" — transfer confirm posts stock
  // movements per line, so a set-based fast path can't apply; switch if volume hurts.
  return bulkOp(ids, op === "confirm" ? confirmStockTransferAction : deleteStockTransferAction);
}
