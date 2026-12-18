"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { effectiveOrderDiscounts } from "@/lib/erp/order-discounts";
import { round2 } from "@/lib/erp/money";
import { and, asc, desc, eq, gte, ilike, inArray, lte, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import {
  deliveryNotes, deliveryNoteLines, salesOrders, salesOrderLines,
  salesInvoices, salesInvoiceLines, salesReturns, items, stockMovements, stockMovementBatches,
  journalEntries, warehouses, stockSerials} from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { resolveAccountIds } from "@/lib/erp/accounting-config";
import { postEntry, reverseEntry } from "@/lib/erp/posting";
import { deliveryDependents, dependentsList } from "@/lib/erp/doc-dependents";
import { movementBatches, putBackOutbound } from "@/lib/erp/stock-reversal";
import { settleLandedCostOnSaleCancel } from "@/lib/erp/cost-adjust";
import { postStockMovement } from "@/lib/erp/inventory";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
import { marketplaceCodesFor } from "@/lib/erp/marketplace-code";
import { recordAudit } from "@/lib/erp/audit";
import { linkDocuments } from "@/lib/erp/links";
import { recomputeSalesOrderStatus } from "@/lib/erp/sales-order";
import { getBaseCurrencyCode, resolveCurrency } from "@/lib/erp/currency";
const EPS = 1e-6;

async function nextNumber(prefix: string, orgId: string, year: number): Promise<string> {
  return nextDocumentNumber(db, orgId, prefix, year);
}

export type Pick = { itemId: string; quantity: number; warehouseId?: string };

export type DeliverableLine = {
  itemId: string; code: string; name: string; ordered: number; delivered: number; remaining: number;
  warehouseId: string | null; stockByWarehouse: Record<string, number>; marketplaceCode?: string;
};

/**
 * Recall a confirmed/partial sales order's still-undelivered lines for the
 * delivery form: remaining qty + current on-hand per warehouse per item.
 */
export async function getDeliverableOrderLinesAction(salesOrderId: string): Promise<
  ActionState & { lines?: DeliverableLine[]; defaultWarehouseId?: string; channel?: string }
> {
  const auth = await authorizeErp("sales.view");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [so] = await db.select().from(salesOrders)
      .where(and(eq(salesOrders.id, salesOrderId), eq(salesOrders.organizationId, auth.orgId))).limit(1);
    if (!so) return { error: "الأمر غير موجود" };

    const ols = await db
      .select({ itemId: salesOrderLines.itemId, quantity: salesOrderLines.quantity, deliveredQty: salesOrderLines.deliveredQty, warehouseId: salesOrderLines.warehouseId, code: items.code, name: items.nameAr })
      .from(salesOrderLines).leftJoin(items, eq(items.id, salesOrderLines.itemId))
      .where(eq(salesOrderLines.salesOrderId, so.id));

    const lines = ols
      .map((l): DeliverableLine => {
        const ordered = Number(l.quantity), delivered = Number(l.deliveredQty);
        return { itemId: l.itemId, code: l.code ?? "", name: l.name ?? "", ordered, delivered, remaining: round2(ordered - delivered), warehouseId: l.warehouseId, stockByWarehouse: {} as Record<string, number> };
      })
      .filter((l) => l.remaining > EPS);

    const itemIds = lines.map((l) => l.itemId);
    if (itemIds.length) {
      const sm = await db
        .select({ itemId: stockMovements.itemId, warehouseId: stockMovements.warehouseId, bal: stockMovements.balanceQuantity })
        .from(stockMovements)
        .where(and(eq(stockMovements.organizationId, auth.orgId), inArray(stockMovements.itemId, itemIds)))
        .orderBy(desc(stockMovements.createdAt), desc(sql`CASE WHEN split_part(${stockMovements.number}, '-', 3) ~ '^[0-9]+$' THEN split_part(${stockMovements.number}, '-', 3)::numeric ELSE 0 END`));
      const seen = new Set<string>();
      const byItem = new Map(lines.map((l) => [l.itemId, l]));
      for (const m of sm) {
        const key = `${m.itemId}|${m.warehouseId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const line = byItem.get(m.itemId);
        if (line) line.stockByWarehouse[m.warehouseId] = Number(m.bal);
      }
    }

    // Marketplace SKU (ASIN for Amazon / كود نون for Noon) per line, keyed off the
    // ORDER's channel — so a delivery from an Amazon order shows the ASIN, etc.
    const mkt = await marketplaceCodesFor(auth.orgId, so.channel, itemIds);
    for (const l of lines) l.marketplaceCode = mkt.get(l.itemId);

    // Default warehouse = first active (delivery issues from one).
    const [wh] = await db.select({ id: warehouses.id }).from(warehouses)
      .where(and(eq(warehouses.organizationId, auth.orgId), eq(warehouses.isActive, true))).orderBy(asc(warehouses.code)).limit(1);
    return { ok: true, lines, defaultWarehouseId: wh?.id, channel: so.channel };
  });
}

/**
 * Save a delivery as a DRAFT from a confirmed/partial sales order — no stock, no
 * COGS, the order is NOT advanced (save → draft, confirm → post). `picks` set the
 * delivered quantity per item (≤ remaining) with an optional per-line
 * `warehouseId`. `date` is the delivery date. Confirm later to post.
 */
export async function createDeliveryFromOrderAction(salesOrderId: string, picks?: Pick[], date?: string): Promise<ActionState & { id?: string }> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [so] = await db.select().from(salesOrders)
      .where(and(eq(salesOrders.id, salesOrderId), eq(salesOrders.organizationId, auth.orgId))).limit(1);
    if (!so) return { error: "الأمر غير موجود" };
    if (so.status !== "CONFIRMED" && so.status !== "PARTIALLY_DELIVERED") return { error: "يمكن التسليم من أمر مؤكّد أو منفّذ جزئياً فقط" };

    const orderLines = await db.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId, quantity: salesOrderLines.quantity, deliveredQty: salesOrderLines.deliveredQty, warehouseId: salesOrderLines.warehouseId })
      .from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, so.id));

    // Per-line pick warehouses flow into stock movements — verify they belong to the org.
    const pickWhIds = [...new Set((picks ?? []).map((p) => p.warehouseId).filter((w): w is string => !!w))];
    if (pickWhIds.length) {
      const okWh = await db.select({ id: warehouses.id }).from(warehouses)
        .where(and(inArray(warehouses.id, pickWhIds), eq(warehouses.organizationId, auth.orgId)));
      if (okWh.length !== pickWhIds.length) return { error: "مستودع غير صالح في أحد البنود" };
    }
    const pickBy = new Map((picks ?? []).map((p) => [p.itemId, p]));
    const toDeliver: { itemId: string; qty: number; warehouseId: string | null }[] = [];
    for (const l of orderLines) {
      const remaining = round2(Number(l.quantity) - Number(l.deliveredQty));
      const p = picks ? pickBy.get(l.itemId) : undefined;
      const want = picks ? (p?.quantity ?? 0) : remaining;
      if (want < -EPS) return { error: "كمية غير صالحة" };
      if (want > remaining + EPS) return { error: "الكمية المسلّمة أكبر من المتبقّي للصنف" };
      // Fall back to the order line's warehouse when no explicit pick — otherwise a
      // pick-less fulfill would issue from the default warehouse, not the line's.
      if (want > EPS) toDeliver.push({ itemId: l.itemId, qty: round2(want), warehouseId: (p?.warehouseId ?? l.warehouseId) || null });
    }
    if (toDeliver.length === 0) return { error: "لا توجد كميات للتسليم" };

    // Header warehouse = first line's warehouse, else any active warehouse.
    const [wh] = await db.select({ id: warehouses.id }).from(warehouses)
      .where(and(eq(warehouses.organizationId, auth.orgId), eq(warehouses.isActive, true))).orderBy(asc(warehouses.code)).limit(1);
    const headerWh = toDeliver.find((t) => t.warehouseId)?.warehouseId || wh?.id;
    if (!headerWh) return { error: "لا يوجد مستودع" };

    const deliveryDate = date ? new Date(date) : new Date(so.date);
    const number = await nextNumber("DLV", auth.orgId, deliveryDate.getFullYear());
    try {
      const id = await db.transaction(async (tx) => {
        const [dn] = await tx.insert(deliveryNotes).values({
          organizationId: auth.orgId, number, date: deliveryDate, status: "DRAFT",
          salesOrderId: so.id, customerId: so.customerId, warehouseId: headerWh, notes: `تسليم أمر ${so.number}`,
        }).returning({ id: deliveryNotes.id });
        await tx.insert(deliveryNoteLines).values(toDeliver.map((t) => ({
          deliveryNoteId: dn.id, itemId: t.itemId, warehouseId: t.warehouseId ?? headerWh, quantity: String(t.qty),
        })));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "DELIVERY_NOTE", entityId: dn.id, entityNumber: number, summary: `حفظ مسودة إذن صرف ${number} من أمر بيع ${so.number}` });
        return dn.id;
      });
      revalidatePath("/sales/deliveries");
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ التسليم" };
    }
  });
}

/**
 * Confirm a DRAFT delivery → POST it: issue stock OUT at WAC + Dr COGS (5101) /
 * Cr Inventory (1104), advance the order's deliveredQty, recompute the order
 * status, link + audit, flip DRAFT → DELIVERED. Re-validates ≤ remaining.
 */
/**
 * Mark the serials leaving on this delivery as SOLD. Oldest received first — the same
 * order the costing engine depletes stock in, so the serial ledger tells the same story
 * as the value ledger.
 *
 * Refuses when there are not enough serials in stock: that means the two ledgers already
 * disagree, and shipping anyway would bury the discrepancy instead of surfacing it.
 *
 * ponytail: FIFO, not hand-picked. A trader who needs to ship one SPECIFIC unit (a
 * repaired return, a demo piece) has no way to say so yet — add a picker on the delivery
 * form when that comes up.
 */
async function consumeSerialsForDelivery(
  tx: Tx,
  orgId: string,
  dn: { id: string; number: string; date: Date | string },
  customerId: string | null,
  lines: { itemId: string; quantity: string | number; warehouseId: string | null }[],
): Promise<void> {
  const itemIds = [...new Set(lines.map((l) => l.itemId))];
  if (!itemIds.length) return;

  const tracked = await tx.select({ id: items.id, code: items.code, tracking: items.tracking })
    .from(items).where(and(eq(items.organizationId, orgId), inArray(items.id, itemIds)));
  const serialItems = new Map(tracked.filter((i) => i.tracking === "SERIAL").map((i) => [i.id, i.code]));
  if (!serialItems.size) return;

  for (const itemId of serialItems.keys()) {
    const want = Math.round(lines.filter((l) => l.itemId === itemId).reduce((s, l) => s + Number(l.quantity), 0));
    if (want <= 0) continue;

    // FOR UPDATE SKIP LOCKED is wrong here: two concurrent deliveries must not silently
    // ship different units of the same allocation — one waits, then re-counts.
    const available = await tx.select({ id: stockSerials.id })
      .from(stockSerials)
      .where(and(
        eq(stockSerials.organizationId, orgId),
        eq(stockSerials.itemId, itemId),
        inArray(stockSerials.status, ["IN_STOCK", "RETURNED"]),
      ))
      .orderBy(asc(stockSerials.receivedAt))
      .limit(want)
      .for("update");

    if (available.length < want) {
      throw new Error(`${serialItems.get(itemId)}: المتاح ${available.length} رقم تسلسلي والمطلوب ${want} — راجع الأرقام المسجّلة`);
    }

    await tx.update(stockSerials)
      .set({ status: "SOLD", deliveryId: dn.id, customerId, soldAt: new Date(dn.date), updatedAt: new Date() })
      .where(inArray(stockSerials.id, available.map((a) => a.id)));
  }
}

export async function confirmDeliveryAction(deliveryId: string): Promise<ActionState & { id?: string }> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "التسليم غير موجود" };
    if (dn.status !== "DRAFT") return { error: "تم تأكيد التسليم بالفعل" };
    if (!dn.salesOrderId) return { error: "التسليم غير مرتبط بأمر بيع" };

    const [so] = await db.select().from(salesOrders)
      .where(and(eq(salesOrders.id, dn.salesOrderId), eq(salesOrders.organizationId, auth.orgId))).limit(1);
    if (!so) return { error: "أمر البيع غير موجود" };
    // Re-read the order's status at confirm time rather than trusting it from when
    // the draft was saved: cancelling an order leaves its drafts untouched, so
    // without this a stale draft still ships stock and posts COGS against a
    // cancelled order — and recomputeSalesOrderStatus below would then quietly flip
    // the order back to DELIVERED.
    if (so.status === "CANCELLED") return { error: "أمر البيع ملغي — لا يمكن تأكيد التسليم" };
    if (so.status === "CLOSED") return { error: "أمر البيع مغلق — أعد فتحه أولاً لتأكيد التسليم" };
    if (so.status === "DRAFT") return { error: "أمر البيع لم يُؤكَّد بعد" };

    const dnLines = await db.select({ itemId: deliveryNoteLines.itemId, quantity: deliveryNoteLines.quantity, warehouseId: deliveryNoteLines.warehouseId })
      .from(deliveryNoteLines).where(eq(deliveryNoteLines.deliveryNoteId, dn.id));

    const A = await resolveAccountIds(auth.orgId, ["5101", "1104"]);
    // Refuse rather than post stock without the matching GL entry: postStockMovement
    // below drops inventory value regardless, so skipping the entry would leave the
    // stock ledger and GL 1104 permanently, silently out of step (the valuation
    // report reconciles the two and would never balance again). Same guard as
    // confirmGoodsReceiptAction.
    if (!A["5101"] || !A["1104"]) return { error: "حسابات التسليم غير مكتملة (ت.ب.م/المخزون)." };

    const deliveryDate = new Date(dn.date);
    try {
      await db.transaction(async (tx) => {
        // Lock the order lines FOR UPDATE and re-validate the "≤ remaining" check
        // INSIDE the tx — otherwise two concurrent partial deliveries both read a
        // stale deliveredQty, both pass, and the order is over-delivered (doubled COGS).
        const soLines = await tx.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId, quantity: salesOrderLines.quantity, deliveredQty: salesOrderLines.deliveredQty })
          .from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, so.id)).for("update");
        const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
        // Validate AGGREGATED per item — duplicate lines for the same item (on
        // either document) would each pass an individual ≤-remaining check while
        // their sum over-delivers the order.
        const orderedByItem = new Map<string, number>(), deliveredByItem = new Map<string, number>(), wantByItem = new Map<string, number>();
        for (const l of soLines) {
          orderedByItem.set(l.itemId, (orderedByItem.get(l.itemId) ?? 0) + Number(l.quantity));
          deliveredByItem.set(l.itemId, (deliveredByItem.get(l.itemId) ?? 0) + Number(l.deliveredQty));
        }
        for (const dl of dnLines) wantByItem.set(dl.itemId, (wantByItem.get(dl.itemId) ?? 0) + Number(dl.quantity));
        for (const [itemId, want] of wantByItem) {
          if (!soByItem.has(itemId)) throw new Error("أحد الأصناف غير موجود في أمر البيع");
          const remaining = round2((orderedByItem.get(itemId) ?? 0) - (deliveredByItem.get(itemId) ?? 0));
          if (want > remaining + EPS) throw new Error("الكمية المسلّمة لأحد الأصناف أكبر من المتبقّي — عدّل المسودة");
        }
        let cogs = 0;
        for (const dl of dnLines) {
          const qty = Number(dl.quantity);
          if (qty <= EPS) continue;
          const r = await postStockMovement(tx, {
            orgId: auth.orgId, itemId: dl.itemId, warehouseId: dl.warehouseId || dn.warehouseId, type: "OUT",
            quantity: qty, date: deliveryDate, referenceType: "DELIVERY", referenceId: dn.id, reason: `تسليم ${dn.number}`,
          });
          cogs += r.totalCost;
          const sol = soByItem.get(dl.itemId)!;
          await tx.update(salesOrderLines).set({ deliveredQty: sql`${salesOrderLines.deliveredQty} + ${qty}` }).where(eq(salesOrderLines.id, sol.id));
        }
        cogs = round2(cogs);
        if (cogs > 0) {
          await postEntry(tx, {
            orgId: auth.orgId, date: deliveryDate, sourceType: "DELIVERY_COGS", sourceId: dn.id,
            description: `ت.ب.م تسليم ${dn.number}`, journalType: "GENERAL", userId: auth.userId,
            lines: [
              { accountId: A["5101"], debit: cogs, credit: 0, description: `ت.ب.م ${dn.number}` },
              { accountId: A["1104"], debit: 0, credit: cogs, description: `صرف مخزون ${dn.number}` },
            ],
          });
        }
        await consumeSerialsForDelivery(tx, auth.orgId, dn, so.customerId, dnLines);
        await tx.update(deliveryNotes).set({ status: "DELIVERED" }).where(eq(deliveryNotes.id, dn.id));
        const newStatus = await recomputeSalesOrderStatus(tx, so.id);
        await linkDocuments(tx, { orgId: auth.orgId, fromType: "SALES_ORDER", fromId: so.id, fromNumber: so.number, toType: "DELIVERY_NOTE", toId: dn.id, toNumber: dn.number, relation: "FULFILLS" });
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "POST", entityType: "DELIVERY_NOTE", entityId: dn.id, entityNumber: dn.number, summary: `تأكيد إذن صرف ${dn.number} من أمر بيع ${so.number} (${newStatus === "DELIVERED" ? "كامل" : "جزئي"})`, metadata: { cogs } });
      });
      revalidatePath("/sales/deliveries");
      revalidatePath("/sales/orders");
      revalidatePath(`/sales/deliveries/${dn.number}`);
      return { ok: true, id: dn.id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر تأكيد التسليم" };
    }
  });
}

/**
 * Cancel a DELIVERED delivery note — the "wrong entry" undo, as opposed to مرتجع بيع
 * (goods actually coming back from the customer). Reverses the COGS entry, puts the
 * stock back into the exact lots it left, rolls back the order's deliveredQty, and marks
 * it CANCELLED. Refuses — naming the documents — once it's been invoiced or returned.
 */
export async function cancelDeliveryAction(deliveryId: string): Promise<ActionState> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "التسليم غير موجود" };
    if (dn.status === "DRAFT") return { error: "المسودة تُحذف مباشرة — لا تحتاج إلغاء" };
    if (dn.status === "INVOICED") return { error: "إذن الصرف محوّل لفاتورة — ألغِ الفاتورة أولاً" };
    if (dn.status !== "DELIVERED") return { error: "يمكن إلغاء إذن صرف مؤكّد فقط" };

    const deps = await deliveryDependents(auth.orgId, dn.id);
    if (deps.length) {
      return { error: `لا يمكن إلغاء إذن الصرف — مرتبط بمستندات أخرى: ${dependentsList(deps)}. ألغِ/عالِج هذه المستندات أولاً، أو استخدم «مرتجع بيع» إذا كانت البضاعة رجعت من العميل.` };
    }

    const d = new Date();
    try {
      await db.transaction(async (tx) => {
        const [locked] = await tx.select({ status: deliveryNotes.status, invId: deliveryNotes.salesInvoiceId })
          .from(deliveryNotes).where(eq(deliveryNotes.id, dn.id)).for("update").limit(1);
        if (locked?.status !== "DELIVERED") throw new Error("تم إلغاء إذن الصرف بالفعل");
        if (locked.invId) throw new Error("إذن الصرف مفوتر — ألغِ الفاتورة أولاً");

        // Put the goods back into the exact lots they were taken from, at their own cost.
        // At the value they left with, so the reversed COGS entry matches the stock exactly.
        const moves = await tx.select({ id: stockMovements.id, itemId: stockMovements.itemId, quantity: stockMovements.quantity, unitCost: stockMovements.unitCost, totalCost: stockMovements.totalCost, warehouseId: stockMovements.warehouseId, createdAt: stockMovements.createdAt })
          .from(stockMovements)
          .where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "DELIVERY"), eq(stockMovements.referenceId, dn.id)));
        for (const m of moves) {
          const smb = await movementBatches(tx, [m.id]);
          await putBackOutbound(tx, {
            orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId,
            quantity: Number(m.quantity), unitCost: Number(m.unitCost),
            pinned: smb.map((s) => ({ batchId: s.batchId, quantity: Math.abs(s.quantity) })),
            originalValue: Number(m.totalCost), date: d,
            referenceType: "DELIVERY_REVERSE", referenceId: dn.id, reason: `إلغاء إذن صرف ${dn.number}`,
          });
          // Landed cost posted while these goods were out belongs on them again; one cancelled
          // while they were out must come off them.
          await settleLandedCostOnSaleCancel(tx, {
            orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId, quantity: Math.abs(Number(m.quantity)),
            soldAt: m.createdAt, date: d, userId: auth.userId, reason: `إلغاء إذن صرف ${dn.number}`,
          });
        }

        const entries = await tx.select({ id: journalEntries.id }).from(journalEntries)
          .where(and(eq(journalEntries.organizationId, auth.orgId), eq(journalEntries.sourceType, "DELIVERY_COGS"), eq(journalEntries.sourceId, dn.id), eq(journalEntries.status, "POSTED")));
        for (const e of entries) await reverseEntry(tx, { orgId: auth.orgId, entryId: e.id, date: d, userId: auth.userId, reason: `إلغاء إذن صرف ${dn.number}` });

        if (dn.salesOrderId) {
          const dLines = await tx.select({ itemId: deliveryNoteLines.itemId, quantity: deliveryNoteLines.quantity })
            .from(deliveryNoteLines).where(eq(deliveryNoteLines.deliveryNoteId, dn.id));
          const soLines = await tx.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId })
            .from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, dn.salesOrderId));
          const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
          for (const l of dLines) {
            const sol = soByItem.get(l.itemId);
            if (sol) await tx.update(salesOrderLines).set({ deliveredQty: sql`GREATEST(0, ${salesOrderLines.deliveredQty} - ${Number(l.quantity)})` }).where(eq(salesOrderLines.id, sol.id));
          }
          await recomputeSalesOrderStatus(tx, dn.salesOrderId);
        }

        await tx.update(deliveryNotes).set({ status: "CANCELLED" }).where(eq(deliveryNotes.id, dn.id));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "DELIVERY_NOTE", entityId: dn.id, entityNumber: dn.number, summary: `إلغاء إذن صرف ${dn.number} وعكس أثره على المخزون والحسابات` });
      });
      revalidatePath("/sales/deliveries");
      revalidatePath("/sales/orders");
      revalidatePath(`/sales/deliveries/${dn.number}`);
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء إذن الصرف" };
    }
  });
}

/** Delete a DRAFT delivery (nothing posted yet). Confirmed deliveries are immutable. */
export async function deleteDeliveryAction(deliveryId: string): Promise<ActionState> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "التسليم غير موجود" };
    if (dn.status !== "DRAFT") return { error: "لا يمكن حذف إذن صرف مؤكّد" };
    try {
      await db.transaction(async (tx) => {
        await tx.delete(deliveryNoteLines).where(eq(deliveryNoteLines.deliveryNoteId, dn.id));
        await tx.delete(deliveryNotes).where(eq(deliveryNotes.id, dn.id));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "DELETE", entityType: "DELIVERY_NOTE", entityId: dn.id, entityNumber: dn.number, summary: `حذف مسودة إذن صرف ${dn.number}` });
      });
      revalidatePath("/sales/deliveries");
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر الحذف" };
    }
  });
}

/** Bulk confirm / bill / delete deliveries. Skips rows ineligible for the op. */
/** Mirrors the deliveries list page's filters — the "select all pages" path
 *  re-derives the ids from these SERVER-SIDE. */
export type DeliveriesFilter = { q?: string; status?: string; customer?: string; from?: string; to?: string };

async function matchingDeliveryIds(orgId: string, f: DeliveriesFilter): Promise<string[]> {
  const conds = [eq(deliveryNotes.organizationId, orgId)];
  if (f.q) conds.push(ilike(deliveryNotes.number, `%${f.q}%`));
  if (f.status) conds.push(eq(deliveryNotes.status, f.status));
  if (f.customer) conds.push(eq(deliveryNotes.customerId, f.customer));
  if (f.from) conds.push(gte(deliveryNotes.date, new Date(f.from)));
  if (f.to) conds.push(lte(deliveryNotes.date, new Date(f.to + "T23:59:59")));
  return (await db.select({ id: deliveryNotes.id }).from(deliveryNotes).where(and(...conds))).map((r) => r.id);
}

export async function bulkDeliveriesAction(op: "confirm" | "bill" | "delete" | "reverse", ids: string[], all?: DeliveriesFilter): Promise<ActionState & { count?: number }> {
  const auth = await authorizeErp(op === "delete" ? "sales.create" : "sales.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    if (all) ids = await matchingDeliveryIds(auth.orgId, all);
    if (!ids.length) return { error: "لم تُحدّد أي إذون" };
    let count = 0;
    let lastError: string | undefined;
    for (const id of ids) {
      const r = op === "confirm" ? await confirmDeliveryAction(id)
        : op === "bill" ? await convertDeliveryToInvoiceAction(id)
        : op === "reverse" ? await reverseDeliveryAction(id)
        : await deleteDeliveryAction(id);
      if (r.ok) count++;
      else lastError = r.error;
    }
    if (count === 0) return { error: lastError ?? "تعذّر التنفيذ" };
    return { ok: true, count };
  });
}

export type DeliveryInvoiceLine = { itemId: string; code: string; name: string; quantity: number; unitPrice: number; discountAmount: number; taxAmount: number; totalAmount: number; marketplaceCode?: string };
export type DeliveryInvoicePreview = { lines: DeliveryInvoiceLine[]; subtotal: number; discount: number; tax: number; shipping: number; total: number; channel?: string };

/** Compute the invoice a delivery would produce (priced from the order). */
async function buildDeliveryInvoice(dn: typeof deliveryNotes.$inferSelect): Promise<DeliveryInvoicePreview | { error: string }> {
  if (!dn.salesOrderId) return { error: "التسليم غير مرتبط بأمر بيع" };
  const [so] = await db.select().from(salesOrders).where(eq(salesOrders.id, dn.salesOrderId)).limit(1);
  if (!so) return { error: "أمر البيع غير موجود" };
  const soLines = await db.select().from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, so.id));
  let discounts: number[];
  try {
    discounts = effectiveOrderDiscounts(Number(so.discountAmount), soLines.map(l => ({
      quantity: Number(l.quantity), unitPrice: Number(l.unitPrice), discountAmount: Number(l.discountAmount),
    })));
  } catch (e) { return { error: e instanceof Error ? e.message : "تعذّر توزيع خصم الأمر" }; }
  const soByItem = new Map(soLines.map((l, i) => [l.itemId, { ...l, discountAmount: String(discounts[i]) }]));
  const dnLines = await db.select({ itemId: deliveryNoteLines.itemId, quantity: deliveryNoteLines.quantity, code: items.code, name: items.nameAr })
    .from(deliveryNoteLines).leftJoin(items, eq(items.id, deliveryNoteLines.itemId))
    .where(eq(deliveryNoteLines.deliveryNoteId, dn.id));

  const lines: DeliveryInvoiceLine[] = [];
  let subtotal = 0, discount = 0, tax = 0;
  for (const dl of dnLines) {
    const so2 = soByItem.get(dl.itemId);
    if (!so2) continue;
    const dq = Number(dl.quantity);
    if (dq <= EPS) continue;
    const oq = Number(so2.quantity) || dq;
    const f = oq > 0 ? dq / oq : 0;
    const price = Number(so2.unitPrice);
    const lineDisc = round2(Number(so2.discountAmount) * f);
    const lineTax = round2(Number(so2.taxAmount) * f);
    const lineTotal = round2(price * dq - lineDisc + lineTax);
    subtotal += price * dq; discount += lineDisc; tax += lineTax;
    lines.push({ itemId: dl.itemId, code: dl.code ?? "", name: dl.name ?? "", quantity: dq, unitPrice: price, discountAmount: lineDisc, taxAmount: lineTax, totalAmount: lineTotal });
  }
  subtotal = round2(subtotal); discount = round2(discount); tax = round2(tax);
  // Order-level shipping, pro-rated by the delivered share of the order value
  // (full delivery → the whole amount; mirrors the per-line discount/tax pro-rating).
  // Previously dropped entirely — an order with shipping was invoiced short.
  const orderSubtotal = soLines.reduce((s, l) => s + Number(l.quantity) * Number(l.unitPrice), 0);
  const shipping = orderSubtotal > 0 ? round2(Number(so.shippingAmount) * (subtotal / orderSubtotal)) : 0;
  // Marketplace SKU per line, keyed off the source order's channel (ASIN / كود نون).
  const mkt = await marketplaceCodesFor(so.organizationId, so.channel, lines.map((l) => l.itemId));
  for (const l of lines) l.marketplaceCode = mkt.get(l.itemId);
  return { lines, subtotal, discount, tax, shipping, total: round2(subtotal - discount + tax + shipping), channel: so.channel };
}

/** Preview the invoice a confirmed delivery would produce (for the create form). */
export async function getDeliveryInvoicePreviewAction(deliveryId: string): Promise<ActionState & { preview?: DeliveryInvoicePreview }> {
  const auth = await authorizeErp("sales.view");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "التسليم غير موجود" };
    const built = await buildDeliveryInvoice(dn);
    if ("error" in built) return built;
    return { ok: true, preview: built };
  });
}

/**
 * Bill a confirmed delivery → a DRAFT sales invoice for the delivered quantities
 * (priced from the order, discount/tax pro-rated). No GL until the invoice is
 * posted — posting recognises revenue/AR only (stock + COGS already done at
 * delivery). `date`/`notes` optional.
 */
export async function convertDeliveryToInvoiceAction(
  deliveryId: string,
  date?: string,
  notes?: string,
  currencyCode?: string,
  exchangeRate?: number,
): Promise<ActionState & { invoiceId?: string }> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "التسليم غير موجود" };
    if (dn.status === "DRAFT") return { error: "أكّد إذن الصرف أولاً قبل تحويله إلى فاتورة" };
    if (dn.status === "CANCELLED" || dn.status === "REVERSED") return { error: "إذن الصرف ملغي — لا يمكن فوترته" };
    if (dn.salesInvoiceId) return { error: "التسليم مفوتر بالفعل" };
    const customerId = dn.customerId;
    if (!customerId) return { error: "التسليم غير مرتبط بعميل" };

    const [existing] = await db.select({ id: salesInvoices.id }).from(salesInvoices)
      .where(and(eq(salesInvoices.deliveryNoteId, dn.id), eq(salesInvoices.organizationId, auth.orgId))).limit(1);
    if (existing) return { error: "لهذا التسليم فاتورة بالفعل (مسودة أو مرحّلة)" };

    const built = await buildDeliveryInvoice(dn);
    if ("error" in built) return built;
    if (built.total <= 0) return { error: "لا توجد كميات قابلة للفوترة" };

    const invoiceDate = date ? new Date(date) : new Date(dn.date);
    const number = await nextNumber("SI", auth.orgId, invoiceDate.getFullYear());

    // Multi-currency: delivery amounts are in base currency. A foreign currency only
    // records the display total (base ÷ rate); GL/AR stay in base.
    const baseCode = await getBaseCurrencyCode(auth.orgId);
    const cur = resolveCurrency(baseCode, currencyCode, exchangeRate, built.total);

    try {
      const invoiceId = await db.transaction(async (tx) => {
        const [inv] = await tx.insert(salesInvoices).values({
          organizationId: auth.orgId, number, customerId, deliveryNoteId: dn.id, date: invoiceDate, status: "DRAFT",
          subtotal: String(built.subtotal), discountAmount: String(built.discount), taxAmount: String(built.tax), shippingAmount: String(built.shipping), totalAmount: String(built.total),
          paidAmount: "0", balanceDue: String(built.total), notes: notes || `فاتورة تسليم ${dn.number}`,
          currencyCode: cur.code,
          exchangeRate: String(cur.rate),
          foreignAmount: cur.foreignAmount !== null ? String(cur.foreignAmount) : null,
        }).returning({ id: salesInvoices.id });
        await tx.insert(salesInvoiceLines).values(built.lines.map((l) => ({
          salesInvoiceId: inv.id, itemId: l.itemId, quantity: String(l.quantity), unitPrice: String(l.unitPrice),
          discountAmount: String(l.discountAmount), taxAmount: String(l.taxAmount), totalAmount: String(l.totalAmount),
        })));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "SALES_INVOICE", entityId: inv.id, entityNumber: number, summary: `مسودة فاتورة بيع ${number} من إذن صرف ${dn.number}`, metadata: { total: built.total } });
        return inv.id;
      });
      revalidatePath("/sales/deliveries");
      revalidatePath("/sales/invoices");
      return { ok: true, invoiceId };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إنشاء الفاتورة" };
    }
  });
}

/**
 * Fully reverse a confirmed, UN-invoiced delivery ("عكس الصرف"): restock at the
 * original delivery cost + Dr 1104 / Cr 5101 (reverse COGS), drop the order's
 * deliveredQty so it reopens, mark the delivery REVERSED. Invoiced deliveries
 * must use the invoice return.
 */
export async function reverseDeliveryAction(deliveryId: string): Promise<ActionState & { id?: string }> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "الإذن غير موجود" };
    // Stock-side return: available whether or not the delivery was invoiced (the
    // money side is handled separately by the invoice return).
    if (dn.status !== "DELIVERED" && dn.status !== "INVOICED") return { error: "لا يمكن عكس هذا الإذن" };

    // A posted return already restocked part of this delivery — a full reversal on
    // top would restock those units a second time. Cancel the returns first.
    const [priorRet] = await db.select({ id: salesReturns.id }).from(salesReturns)
      .where(and(eq(salesReturns.deliveryNoteId, dn.id), eq(salesReturns.status, "POSTED"))).limit(1);
    if (priorRet) return { error: "توجد مرتجعات مرحّلة على هذا الإذن — ألغِ المرتجعات أولاً أو استخدم مرتجعًا للكمية المتبقية" };

    const moves = await db.select({ id: stockMovements.id, itemId: stockMovements.itemId, warehouseId: stockMovements.warehouseId, quantity: stockMovements.quantity, unitCost: stockMovements.unitCost })
      .from(stockMovements).where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "DELIVERY"), eq(stockMovements.referenceId, dn.id)));
    if (moves.length === 0) return { error: "لا توجد حركة مخزون للعكس" };

    const A = await resolveAccountIds(auth.orgId, ["5101", "1104"]);
    if (!A["5101"] || !A["1104"]) return { error: "حسابات العكس غير مكتملة" };

    const soLines = dn.salesOrderId
      ? await db.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId }).from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, dn.salesOrderId))
      : [];
    const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
    const date = new Date();

    try {
      await db.transaction(async (tx) => {
        // Re-check under lock: a double-click or a concurrent cancel would otherwise
        // restock the same delivery twice.
        const [locked] = await tx.select({ status: deliveryNotes.status }).from(deliveryNotes)
          .where(and(eq(deliveryNotes.id, dn.id), eq(deliveryNotes.organizationId, auth.orgId))).for("update").limit(1);
        if (locked?.status !== "DELIVERED" && locked?.status !== "INVOICED") throw new Error("تم عكس أو إلغاء إذن الصرف بالفعل");
        let cogs = 0;
        for (const m of moves) {
          const qty = Number(m.quantity), cost = Number(m.unitCost);
          const smb = await tx.select({ batchId: stockMovementBatches.batchId, quantity: stockMovementBatches.quantity }).from(stockMovementBatches).where(eq(stockMovementBatches.movementId, m.id));
          // Post the GL from the value the LEDGER actually re-posts (r.totalCost),
          // not the stored original cost — otherwise GL and the stock ledger drift
          // whenever the pinned lot re-averaged between the original move and now
          // (shows as "غير مطابَق" in valuation). Mirrors the forward path.
          const r = await postStockMovement(tx, {
            // Restock the warehouse the OUT actually issued from (per-line picks may
            // differ from the header warehouse) — else ledger and batches diverge.
            orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId, type: "IN",
            quantity: qty, unitCost: cost, date, allocations: smb.map((s) => ({ batchId: s.batchId, quantity: Math.abs(Number(s.quantity)) })), referenceType: "DELIVERY_REVERSE", referenceId: dn.id, reason: `عكس صرف ${dn.number}`,
          });
          cogs += r.totalCost;
          const sol = soByItem.get(m.itemId);
          if (sol) await tx.update(salesOrderLines).set({ deliveredQty: sql`GREATEST(0, ${salesOrderLines.deliveredQty} - ${qty})` }).where(eq(salesOrderLines.id, sol.id));
        }
        cogs = round2(cogs);
        if (cogs > 0) {
          await postEntry(tx, {
            orgId: auth.orgId, date, sourceType: "DELIVERY_REVERSE", sourceId: dn.id,
            description: `عكس صرف ${dn.number}`, journalType: "GENERAL", userId: auth.userId,
            lines: [
              { accountId: A["1104"], debit: cogs, credit: 0, description: `عكس صرف مخزون ${dn.number}` },
              { accountId: A["5101"], debit: 0, credit: cogs, description: `عكس ت.ب.م ${dn.number}` },
            ],
          });
        }
        await tx.update(deliveryNotes).set({ status: "REVERSED" }).where(eq(deliveryNotes.id, dn.id));
        if (dn.salesOrderId) await recomputeSalesOrderStatus(tx, dn.salesOrderId);
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "REVERSE", entityType: "DELIVERY_NOTE", entityId: dn.id, entityNumber: dn.number, summary: `عكس إذن صرف ${dn.number} — أُعيد فتح الأمر`, metadata: { cogs } });
      });
      revalidatePath("/sales/deliveries");
      revalidatePath("/sales/orders");
      revalidatePath(`/sales/deliveries/${dn.number}`);
      return { ok: true, id: dn.id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر عكس الصرف" };
    }
  });
}

/**
 * One click: the aggregated stock shortages of all DRAFT إذون الصرف → ONE DRAFT
 * stock adjustment (delta = the missing qty per item/warehouse) the user reviews
 * against a physical count (جرد) then posts. Nothing moves until it's confirmed.
 */
export async function createDeliveryShortageAdjustmentAction(): Promise<ActionState & { id?: string; number?: string; count?: number }> {
  const auth = await authorizeErp("inventory.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const { computeDeliveryShortages } = await import("@/lib/erp/delivery-shortages");
    const { shortages } = await computeDeliveryShortages(auth.orgId);
    if (shortages.length === 0) return { error: "لا توجد نواقص — المخزون يغطي كل إذون الصرف المسودة" };
    const lines = shortages.slice(0, 500).map((s) => ({
      itemId: s.itemId, warehouseId: s.warehouseId, mode: "delta" as const, value: s.missing,
    }));
    const { createStockAdjustmentAction } = await import("@/app/actions/erp/stock-adjustments");
    const r = await createStockAdjustmentAction({
      date: new Date().toISOString().slice(0, 10),
      reason: "تسوية نواقص إذون الصرف (جرد)",
      lines,
    });
    if (!r.ok || !r.id) return { error: r.error ?? "تعذّر إنشاء التسوية" };
    revalidatePath("/sales/deliveries");
    return { ok: true, id: r.id, number: r.number, count: lines.length };
  });
}
