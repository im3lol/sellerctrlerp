"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { round2 } from "@/lib/erp/money";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import { salesReturns, salesReturnLines, salesInvoices, salesInvoiceLines, customers, warehouses, journalEntries, stockMovements, stockMovementBatches, deliveryNotes, deliveryNoteLines, salesOrderLines } from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { resolveAccountIds } from "@/lib/erp/accounting-config";
import { postEntry, reverseEntry } from "@/lib/erp/posting";
import { postStockMovement, currentStock } from "@/lib/erp/inventory";
import { recordAudit, tryRecordAudit } from "@/lib/erp/audit";
import { closeReturnedMarketplaceOrder, recomputeAfterReturnReversal, recomputeSalesOrderStatus } from "@/lib/erp/sales-order";
import { planReturnStock, RETURN_DISPOSITIONS } from "@/lib/erp/return-disposition";

export type SaveReturnState = ActionState & { id?: string };

export type ConfirmReturnOpts = { disposition?: string | null; damagedWarehouseId?: string | null;
  /** Internal: set only by confirmPlatformReturnAction, which handles the restock (delivery
   *  return) itself. Bypasses the marketplace-return guard below. Not sent by any UI. */
  viaPlatform?: boolean };

const lineSchema = z.object({
  itemId: z.string().min(1),
  quantity: z.coerce.number().positive(),
  unitPrice: z.coerce.number().min(0),
});
const schema = z.object({
  salesInvoiceId: z.string().min(1, "اختر الفاتورة"),
  date: z.string().min(1, "التاريخ مطلوب"),
  notes: z.string().optional(),
  // Marketplace origin metadata — optional, set by the FBA/CSV return sync, absent for manual returns.
  reason: z.string().optional(),
  disposition: z.enum(RETURN_DISPOSITIONS).optional(),
  channel: z.string().optional(),
  externalReturnId: z.string().optional(),
  lines: z.array(lineSchema).min(1, "أضف بنداً واحداً على الأقل"),
});
async function nextNumber(orgId: string, year: number): Promise<string> {
  return nextDocumentNumber(db, orgId, "SR", year);
}

/**
 * Create a sales return (credit note) as a DRAFT — header + lines only.
 * No GL, no stock, no balance change until it is confirmed.
 */
export async function createSalesReturnAction(input: unknown): Promise<SaveReturnState> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { salesInvoiceId, date, notes, reason, disposition, channel, externalReturnId, lines } = parsed.data;

    const [inv] = await db.select().from(salesInvoices)
      .where(and(eq(salesInvoices.id, salesInvoiceId), eq(salesInvoices.organizationId, auth.orgId))).limit(1);
    if (!inv) return { error: "الفاتورة غير موجودة" };
    if (inv.status === "DRAFT" || inv.status === "CANCELLED") return { error: "لا يمكن إرجاع فاتورة غير مُرحّلة" };

    // remaining = sold − already returned (posted), per item. Counting only the
    // invoice's own quantities would cap each return individually but never against
    // the total: a 10-unit invoice could be returned 10 units any number of times,
    // reversing revenue once per credit note and restocking phantom units each time
    // (every return is its own sourceId, so the GL idempotency index never fires).
    const invLines = await db.select({ itemId: salesInvoiceLines.itemId, quantity: salesInvoiceLines.quantity, unitPrice: salesInvoiceLines.unitPrice })
      .from(salesInvoiceLines).where(eq(salesInvoiceLines.salesInvoiceId, inv.id));
    const soldByItem = new Map<string, number>();
    const priceByItem = new Map<string, number>();
    for (const l of invLines) {
      soldByItem.set(l.itemId, (soldByItem.get(l.itemId) ?? 0) + Number(l.quantity));
      priceByItem.set(l.itemId, Math.max(priceByItem.get(l.itemId) ?? 0, Number(l.unitPrice)));
    }
    const priorRet = await db.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity })
      .from(salesReturnLines).innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.salesReturnId))
      .where(and(eq(salesReturns.salesInvoiceId, inv.id), eq(salesReturns.status, "POSTED")));
    const returnedByItem = new Map<string, number>();
    for (const l of priorRet) returnedByItem.set(l.itemId, (returnedByItem.get(l.itemId) ?? 0) + Number(l.quantity));
    for (const l of lines) {
      const remaining = (soldByItem.get(l.itemId) ?? 0) - (returnedByItem.get(l.itemId) ?? 0);
      if (l.quantity > remaining + 1e-9) return { error: "الكمية المرتجعة أكبر من المتبقّي للصنف" };
      // Credit at most what was billed — a higher client-supplied price would
      // over-reverse revenue and over-credit the customer's balance.
      if (l.unitPrice > (priceByItem.get(l.itemId) ?? 0) + 1e-9) return { error: "سعر المرتجع أعلى من سعر الفاتورة للصنف" };
    }

    const net = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const subtotal = Number(inv.subtotal) || 0;
    const taxRate = subtotal > 0 ? Number(inv.taxAmount) / subtotal : 0;
    const tax = round2(net * taxRate);
    const total = round2(net + tax);

    const [wh] = await db.select({ id: warehouses.id }).from(warehouses)
      .where(and(eq(warehouses.organizationId, auth.orgId), eq(warehouses.isActive, true))).orderBy(asc(warehouses.code)).limit(1);

    // Trace the originating order (via the invoice's delivery) so the return also shows under the order.
    let orderId: string | null = null;
    if (inv.deliveryNoteId) {
      const [d2] = await db.select({ soId: deliveryNotes.salesOrderId }).from(deliveryNotes).where(eq(deliveryNotes.id, inv.deliveryNoteId)).limit(1);
      orderId = d2?.soId ?? null;
    }

    const d = new Date(date);
    const number = await nextNumber(auth.orgId, d.getFullYear());

    try {
      const id = await db.transaction(async (tx) => {
        const [ret] = await tx.insert(salesReturns).values({
          organizationId: auth.orgId, number, date: d, status: "DRAFT",
          customerId: inv.customerId, warehouseId: wh?.id ?? "", salesInvoiceId: inv.id, salesOrderId: orderId,
          totalAmount: String(total), notes: notes || null,
          reason: reason || null, disposition: disposition || null, channel: channel || null, externalReturnId: externalReturnId || null,
        }).returning({ id: salesReturns.id });

        await tx.insert(salesReturnLines).values(lines.map((l) => ({
          salesReturnId: ret.id, itemId: l.itemId, quantity: String(l.quantity),
          unitPrice: String(l.unitPrice), totalAmount: String(round2(l.quantity * l.unitPrice)),
        })));
        return ret.id;
      });

      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "SALES_RETURN", entityId: id, entityNumber: number, summary: `إنشاء مرتجع مبيعات ${number} (مسودة)`, metadata: { total, invoice: inv.number } });
      revalidatePath("/sales/invoices");
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ المرتجع" };
    }
  });
}

/**
 * Confirm (post) a DRAFT sales return — atomic + idempotent:
 *   Dr مردودات المبيعات (4102) = net · Dr ضريبة المخرجات (2102) = tax · Cr العملاء (1103) = total
 *   + restock at WAC and reverse COGS: Dr المخزون (1104) · Cr ت.ب.م (5101)
 *   + reduce the customer balance. Sets status = POSTED.
 */
export async function confirmSalesReturnAction(id: string, opts?: ConfirmReturnOpts): Promise<ActionState> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [ret] = await db.select().from(salesReturns)
      .where(and(eq(salesReturns.id, id), eq(salesReturns.organizationId, auth.orgId))).limit(1);
    if (!ret) return { error: "المرتجع غير موجود" };
    const amazonOrigin=ret.channel==="AMAZON"||(await db.execute(sql`select 1 from sales_invoices i left join delivery_notes d on d.id=i.delivery_note_id and d.organization_id=${auth.orgId} join sales_orders o on o.id=coalesce(i.sales_order_id,d.sales_order_id) and o.organization_id=${auth.orgId} where i.organization_id=${auth.orgId} and (i.id=${ret.salesInvoiceId} or d.id=${ret.deliveryNoteId}) and o.channel='AMAZON' limit 1`)).rows.length>0;
    if (amazonOrigin && (await (await import("@/lib/erp/return-workflow/store")).workflowSettings(auth.orgId)).mode !== "DISABLED") {
      return {error:"ده مرتجع أمازون — اعتمده من شاشة مرتجعات المنصّة"};
    }
    if (ret.status !== "DRAFT") return { error: "المرتجع مُرحّل بالفعل" };

    // R1 guard: a marketplace (channel-tagged) MONEY credit note (deliveryNoteId=null) whose
    // invoice was DELIVERY-billed must be confirmed via the marketplace receipt flow
    // (confirmPlatformReturnAction) — that flow records the disposition AND creates the
    // delivery return that restocks. Confirming it here (the generic register) reverses
    // revenue/VAT/AR but never restocks → permanent inventory/GL divergence.
    if (!opts?.viaPlatform && ret.channel && ret.channel !== "MANUAL" && !ret.deliveryNoteId) {
      const [inv0] = await db.select({ deliveryNoteId: salesInvoices.deliveryNoteId }).from(salesInvoices)
        .where(and(eq(salesInvoices.id, ret.salesInvoiceId ?? ""), eq(salesInvoices.organizationId, auth.orgId))).limit(1);
      if (inv0?.deliveryNoteId) return { error: "ده مرتجع منصّة — أكّده من «مرتجعات المنصّة» لتسجيل قرار الاستلام وإرجاع المخزون." };
    }

    // Effective disposition: the operator's confirm-time choice overrides the stored
    // (marketplace-suggested) one. A designated damaged warehouse must belong to the org
    // and be active — else an unsellable unit is written off (never restocked to sellable).
    const effDisposition = opts?.disposition ?? ret.disposition ?? null;
    let damagedWh: string | null = null;
    if (opts?.damagedWarehouseId) {
      const [dw] = await db.select({ id: warehouses.id }).from(warehouses)
        .where(and(eq(warehouses.id, opts.damagedWarehouseId), eq(warehouses.organizationId, auth.orgId), eq(warehouses.isActive, true))).limit(1);
      if (!dw) return { error: "المخزن المخصّص للتالف غير صالح" };
      damagedWh = dw.id;
    }

    // Delivery return (stock side): restock + Dr 1104 / Cr 5101 (reverse COGS), drop deliveredQty.
    if (ret.deliveryNoteId) {
      const [dn] = await db.select().from(deliveryNotes).where(eq(deliveryNotes.id, ret.deliveryNoteId)).limit(1);
      if (!dn) return { error: "إذن الصرف غير موجود" };
      const rLines = await db.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity, unitPrice: salesReturnLines.unitPrice })
        .from(salesReturnLines).where(eq(salesReturnLines.salesReturnId, id));
      if (rLines.length === 0) return { error: "لا توجد بنود في المرتجع" };
      // Restock cost is recomputed server-side from the ORIGINAL delivery's stock
      // movements (the WAC the goods left at) — never trusted from the client-supplied
      // unitPrice, so a crafted request can't restock / reverse COGS at an arbitrary amount.
      const delMoves = await db.select({ itemId: stockMovements.itemId, unitCost: stockMovements.unitCost, warehouseId: stockMovements.warehouseId })
        .from(stockMovements).where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "DELIVERY"), eq(stockMovements.referenceId, dn.id)));
      const costByItem = new Map(delMoves.map((m) => [m.itemId, Number(m.unitCost)]));
      // Fallback for items with no movement under the delivery: the item's current
      // average cost — never the client-supplied sale price (which would restock /
      // reverse COGS at an arbitrary amount, contradicting the comment above).
      for (const l of rLines) {
        if (!costByItem.has(l.itemId)) {
          const { avgCost } = await currentStock(auth.orgId, l.itemId, dn.warehouseId);
          costByItem.set(l.itemId, avgCost);
        }
      }
      const costOf = (l: { itemId: string; unitPrice: string | number }) => costByItem.get(l.itemId) ?? 0;
      // Restock the warehouse the item actually shipped from (per-line picks may
      // differ from the header warehouse) — else per-warehouse balances corrupt.
      const whByItem = new Map(delMoves.map((m) => [m.itemId, m.warehouseId]));
      const net = round2(rLines.reduce((s, l) => s + Number(l.quantity) * costOf(l), 0));
      const A = await resolveAccountIds(auth.orgId, ["1104", "5101", "5301"]);
      if (!A["1104"] || !A["5101"]) return { error: "حسابات الترحيل غير مكتملة." };
      // Per-item sellable warehouse is the one each line shipped from; disposition decides
      // whether goods go back there, to a damaged warehouse, or are written off (no restock).
      const plan = planReturnStock(effDisposition, "", damagedWh);
      if (plan.kind === "WRITE_OFF" && !A["5301"]) return { error: "حساب «عجز وتالف المخزون» (5301) غير موجود — أضِفه لشطب المرتجع التالف." };
      const soLines = dn.salesOrderId
        ? await db.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId }).from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, dn.salesOrderId))
        : [];
      const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
      const d = ret.date instanceof Date ? ret.date : new Date(ret.date);
      try {
        await db.transaction(async (tx) => {
          // Serialize sibling confirms on the same delivery, then re-check remaining —
          // the create-time cap only counts POSTED priors, so two DRAFTs for the full
          // quantity would otherwise both confirm (double restock + double COGS reversal).
          await tx.execute(sql`select 1 from delivery_notes where id = ${dn.id} for update`);
          // The return itself, locked: a double-click must not post it twice.
          const [liveRet] = await tx.select({ status: salesReturns.status }).from(salesReturns).where(eq(salesReturns.id, ret.id)).for("update").limit(1);
          if (liveRet?.status !== "DRAFT") throw new Error("المرتجع مُرحّل بالفعل");
          const dnLines = await tx.select({ itemId: deliveryNoteLines.itemId, quantity: deliveryNoteLines.quantity })
            .from(deliveryNoteLines).where(eq(deliveryNoteLines.deliveryNoteId, dn.id));
          const deliveredByItem = new Map<string, number>();
          for (const l of dnLines) deliveredByItem.set(l.itemId, (deliveredByItem.get(l.itemId) ?? 0) + Number(l.quantity));
          const prior = await tx.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity })
            .from(salesReturnLines).innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.salesReturnId))
            .where(and(eq(salesReturns.deliveryNoteId, dn.id), eq(salesReturns.status, "POSTED")));
          const returnedByItem = new Map<string, number>();
          for (const l of prior) returnedByItem.set(l.itemId, (returnedByItem.get(l.itemId) ?? 0) + Number(l.quantity));
          let restockCost = 0;
          for (const l of rLines) {
            const remaining = (deliveredByItem.get(l.itemId) ?? 0) - (returnedByItem.get(l.itemId) ?? 0);
            if (Number(l.quantity) > remaining + 1e-9) throw new Error("الكمية المرتجعة أكبر من المتبقّي للصنف");
          }
          for (const l of rLines) {
            const q = Number(l.quantity);
            // Always drop deliveredQty (the unit physically came back regardless of condition).
            // Restock stock only when the goods re-enter inventory (sellable or damaged wh);
            // a write-off books no IN — the cost becomes a 5301 loss below.
            if (plan.kind === "RESTOCK") {
              const wh = plan.warehouseId || whByItem.get(l.itemId) || dn.warehouseId;
              const r = await postStockMovement(tx, { orgId: auth.orgId, itemId: l.itemId, warehouseId: wh, type: "IN", quantity: q, unitCost: costOf(l), date: d, referenceType: "SALES_RETURN", referenceId: ret.id, reason: `مرتجع إذن صرف ${dn.number}` });
              restockCost = round2(restockCost + r.totalCost);
            }
            const sol = soByItem.get(l.itemId);
            if (sol) await tx.update(salesOrderLines).set({ deliveredQty: sql`GREATEST(0, ${salesOrderLines.deliveredQty} - ${q})` }).where(eq(salesOrderLines.id, sol.id));
          }
          // RESTOCK: cost returns to inventory (Dr 1104 / Cr 5101, reversing COGS).
          // WRITE_OFF: cost is a damaged-goods loss (Dr 5301 / Cr 5101) — no inventory added.
          await postEntry(tx, { orgId: auth.orgId, date: d, sourceType: "SALES_RETURN", sourceId: ret.id, description: `مرتجع إذن صرف ${dn.number}`, journalType: "GENERAL", userId: auth.userId, lines: [
            { accountId: plan.kind === "RESTOCK" ? A["1104"] : A["5301"], debit: plan.kind === "RESTOCK" ? restockCost : net, credit: 0, description: plan.kind === "RESTOCK" ? `إرجاع مخزون ${ret.number}` : `تالف مرتجع ${ret.number}` },
            { accountId: A["5101"], debit: 0, credit: plan.kind === "RESTOCK" ? restockCost : net, description: `عكس ت.ب.م ${ret.number}` },
          ] });
          if (dn.salesOrderId) { await recomputeSalesOrderStatus(tx, dn.salesOrderId); await closeReturnedMarketplaceOrder(tx, dn.salesOrderId); }
          await tx.update(salesReturns).set({ status: "POSTED" }).where(eq(salesReturns.id, ret.id));
          await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "POST", entityType: "SALES_RETURN", entityId: ret.id, entityNumber: ret.number, summary: `تأكيد مرتجع إذن صرف ${dn.number}`, metadata: { net } });
        });
        revalidatePath("/sales/deliveries");
        revalidatePath("/sales/orders");
        revalidatePath("/accounting/journal");
        return { ok: true };
      } catch (e) {
        return { error: e instanceof Error ? e.message : "تعذّر ترحيل المرتجع" };
      }
    }

    const [inv] = await db.select().from(salesInvoices)
      .where(and(eq(salesInvoices.id, ret.salesInvoiceId ?? ""), eq(salesInvoices.organizationId, auth.orgId))).limit(1);
    if (!inv) return { error: "الفاتورة غير موجودة" };
    if (inv.status === "DRAFT" || inv.status === "CANCELLED") return { error: "لا يمكن إرجاع فاتورة غير مُرحّلة" };

    const retLines = await db.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity, unitPrice: salesReturnLines.unitPrice })
      .from(salesReturnLines).where(eq(salesReturnLines.salesReturnId, id));
    if (retLines.length === 0) return { error: "لا توجد بنود في المرتجع" };
    const lines = retLines.map((l) => ({ itemId: l.itemId, quantity: Number(l.quantity), unitPrice: Number(l.unitPrice) }));

    const net = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const subtotal = Number(inv.subtotal) || 0;
    const taxRate = subtotal > 0 ? Number(inv.taxAmount) / subtotal : 0;
    const tax = round2(net * taxRate);
    const total = round2(net + tax);

    const A = await resolveAccountIds(auth.orgId, ["4102", "2102", "1103", "1104", "5101", "5301"]);
    if (!A["4102"] || !A["1103"]) return { error: "حسابات الترحيل غير مكتملة (مردودات/العملاء)." };
    const invPlan = planReturnStock(effDisposition, ret.warehouseId, damagedWh);
    if (invPlan.kind === "WRITE_OFF" && !A["5301"]) return { error: "حساب «عجز وتالف المخزون» (5301) غير موجود — أضِفه لشطب المرتجع التالف." };

    const whId = ret.warehouseId;
    const d = ret.date instanceof Date ? ret.date : new Date(ret.date);

    try {
      await db.transaction(async (tx) => {
        // Serialize sibling confirms on the same invoice, then re-check remaining —
        // the create-time cap only counts POSTED priors, so two DRAFTs for the full
        // quantity would otherwise both confirm (double revenue reversal + AR credit).
        await tx.execute(sql`select 1 from sales_invoices where id = ${inv.id} for update`);
        // The return itself, locked: a double-click must not post it twice.
        const [liveRet] = await tx.select({ status: salesReturns.status }).from(salesReturns).where(eq(salesReturns.id, ret.id)).for("update").limit(1);
        if (liveRet?.status !== "DRAFT") throw new Error("المرتجع مُرحّل بالفعل");
        const invLines = await tx.select({ itemId: salesInvoiceLines.itemId, quantity: salesInvoiceLines.quantity })
          .from(salesInvoiceLines).where(eq(salesInvoiceLines.salesInvoiceId, inv.id));
        const soldByItem = new Map<string, number>();
        for (const l of invLines) soldByItem.set(l.itemId, (soldByItem.get(l.itemId) ?? 0) + Number(l.quantity));
        const prior = await tx.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity })
          .from(salesReturnLines).innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.salesReturnId))
          .where(and(eq(salesReturns.salesInvoiceId, inv.id), eq(salesReturns.status, "POSTED")));
        const returnedByItem = new Map<string, number>();
        for (const l of prior) returnedByItem.set(l.itemId, (returnedByItem.get(l.itemId) ?? 0) + Number(l.quantity));
        for (const l of lines) {
          const remaining = (soldByItem.get(l.itemId) ?? 0) - (returnedByItem.get(l.itemId) ?? 0);
          if (l.quantity > remaining + 1e-9) throw new Error("الكمية المرتجعة أكبر من المتبقّي للصنف");
        }

        // Revenue + VAT reversal.
        const revLines = [
          { accountId: A["4102"], debit: net, credit: 0, description: `مرتجع ${ret.number}` },
          { accountId: A["1103"], debit: 0, credit: total, description: `إشعار دائن ${inv.number}` },
        ];
        if (tax > 0 && A["2102"]) revLines.splice(1, 0, { accountId: A["2102"], debit: tax, credit: 0, description: `عكس ضريبة ${ret.number}` });
        await postEntry(tx, {
          orgId: auth.orgId, date: d, sourceType: "SALES_RETURN", sourceId: ret.id,
          description: `مرتجع مبيعات ${ret.number} — فاتورة ${inv.number}`, journalType: "SALES", userId: auth.userId, lines: revLines,
        });

        // Restock + reverse COGS ONLY for a standalone invoice (no delivery). When the
        // invoice was billed from a delivery, the stock side is handled by the
        // delivery's own return (مرتجع إذن الصرف) — this credit note is money-only.
        let cogs = 0;
        if (!inv.deliveryNoteId && whId && A["1104"] && A["5101"]) {
          for (const l of lines) {
            const { avgCost } = await currentStock(auth.orgId, l.itemId, whId, tx);
            if (invPlan.kind === "RESTOCK") {
              const r = await postStockMovement(tx, {
                orgId: auth.orgId, itemId: l.itemId, warehouseId: invPlan.warehouseId, type: "IN",
                quantity: l.quantity, unitCost: avgCost, date: d,
                referenceType: "SALES_RETURN", referenceId: ret.id, reason: `مرتجع بيع ${ret.number}`,
              });
              cogs += r.totalCost;
            } else {
              // Write-off: no stock IN. Cost (at the sellable warehouse's WAC) becomes a loss.
              cogs += round2(l.quantity * avgCost);
            }
          }
          if (cogs > 0) {
            // RESTOCK: cost back to inventory (Dr 1104). WRITE_OFF: cost to 5301 loss. Cr 5101 either way.
            await postEntry(tx, {
              orgId: auth.orgId, date: d, sourceType: "SALES_RETURN_COGS", sourceId: ret.id,
              description: invPlan.kind === "RESTOCK" ? `عكس ت.ب.م مرتجع ${ret.number}` : `تالف مرتجع ${ret.number}`, journalType: "GENERAL",
              lines: [
                { accountId: invPlan.kind === "RESTOCK" ? A["1104"] : A["5301"], debit: cogs, credit: 0, description: invPlan.kind === "RESTOCK" ? `إرجاع مخزون ${ret.number}` : `تالف مرتجع ${ret.number}` },
                { accountId: A["5101"], debit: 0, credit: cogs, description: `عكس ت.ب.م ${ret.number}` },
              ],
            });
          }
        }

        // Give the billed quantity back to the order so credited goods can be re-invoiced.
        if (ret.salesOrderId) {
          const soLines = await tx.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId })
            .from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, ret.salesOrderId));
          const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
          for (const l of lines) {
            const sol = soByItem.get(l.itemId);
            if (sol) await tx.update(salesOrderLines).set({ invoicedQty: sql`GREATEST(0, ${salesOrderLines.invoicedQty} - ${l.quantity})` }).where(eq(salesOrderLines.id, sol.id));
          }
          await recomputeSalesOrderStatus(tx, ret.salesOrderId);
          await closeReturnedMarketplaceOrder(tx, ret.salesOrderId);
        }

        // The credit note reduces what the customer owes, so it has to move BOTH
        // representations of that debt. customers.balance alone left salesInvoices
        // .balanceDue untouched, so a fully-returned invoice still showed its full
        // balance: it sat in AR aging forever, and createReceiptVoucherAction — which
        // validates against balanceDue — would happily accept payment for a debt that
        // no longer existed, driving customers.balance negative.
        // paidAmount is deliberately not touched: a return is not a payment. That
        // makes balanceDue = total − paid − returned, which is what is actually owed.
        // Not clamped at 0, for the same reason customers.balance isn't: an invoice
        // paid 600 of 1000 and then returned in full leaves us owing the customer
        // 600, and a negative balanceDue says exactly that. Clamping would also break
        // reverseSalesReturnAction, which adds the same figure back — from 0 it would
        // restore 1000 rather than the 400 that was really outstanding.
        await tx.update(customers).set({ balance: sql`${customers.balance} - ${total}` }).where(eq(customers.id, ret.customerId));
        await tx.update(salesInvoices)
          .set({ balanceDue: sql`${salesInvoices.balanceDue} - ${total}` })
          .where(eq(salesInvoices.id, inv.id));
        await tx.update(salesReturns).set({ status: "POSTED" }).where(eq(salesReturns.id, ret.id));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CONFIRM", entityType: "SALES_RETURN", entityId: ret.id, entityNumber: ret.number, summary: `تأكيد وترحيل مرتجع مبيعات ${ret.number}`, metadata: { total, invoice: inv.number } });
      });

      revalidatePath("/sales/invoices");
      revalidatePath("/accounting/journal");
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر ترحيل المرتجع" };
    }
  });
}

export type ReturnPick = { itemId: string; quantity: number; unitPrice: number };

/**
 * One-shot return from a posted sales invoice: create the credit-note draft for
 * the picked quantities and immediately confirm (post) it. Used by the "مرتجع"
 * shortcut on the invoice page.
 */
export async function returnFromSalesInvoiceAction(invoiceId: string, picks: ReturnPick[], date?: string): Promise<ActionState & { id?: string }> {
  const lines = picks.filter((p) => p.quantity > 0);
  if (lines.length === 0) return { error: "حدّد كمية مرتجعة لبند واحد على الأقل" };
  const created = await createSalesReturnAction({ salesInvoiceId: invoiceId, date: date || new Date().toISOString().slice(0, 10), lines });
  if (!created.ok || !created.id) return created;
  const posted = await confirmSalesReturnAction(created.id);
  if (!posted.ok) return { error: posted.error, id: created.id };
  revalidatePath("/sales/invoices");
  return { ok: true, id: created.id };
}

/** Delete a DRAFT sales return (header + lines). Posted returns are immutable. */
export async function deleteSalesReturnAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const [ret] = await db.select({ status: salesReturns.status }).from(salesReturns)
      .where(and(eq(salesReturns.id, id), eq(salesReturns.organizationId, auth.orgId))).limit(1);
    if (!ret) return { error: "المرتجع غير موجود" };
    if (ret.status !== "DRAFT") return { error: "لا يمكن حذف مرتجع مُرحّل" };

    await db.transaction(async (tx) => {
      await tx.delete(salesReturnLines).where(eq(salesReturnLines.salesReturnId, id));
      await tx.delete(salesReturns).where(and(eq(salesReturns.id, id), eq(salesReturns.organizationId, auth.orgId)));
    });

    revalidatePath("/sales/invoices");
    return { ok: true };
  });
}

/**
 * Cancel a POSTED sales return: reverse its GL entries (revenue/VAT + any COGS),
 * undo any restock, restore the customer balance, and mark it CANCELLED.
 */
export async function reverseSalesReturnAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [ret] = await db.select().from(salesReturns)
      .where(and(eq(salesReturns.id, id), eq(salesReturns.organizationId, auth.orgId))).limit(1);
    if (!ret) return { error: "المرتجع غير موجود" };
    if (ret.status !== "POSTED") return { error: "يمكن إلغاء مرتجع مُرحّل فقط" };
    if (await (await import("@/lib/erp/return-workflow/sources")).workflowDocumentOwned(auth.orgId,id)) {
      return {error:"اعكس هذا المستند من شاشة مرتجعات المنصّة علشان الربط يفضل سليم"};
    }
    const total = Number(ret.totalAmount);
    const d = new Date();
    try {
      await db.transaction(async (tx) => {
        // Money side: only an INVOICE return (deliveryNoteId null) booked revenue/VAT/AR
        // as sourceType SALES_RETURN — reverse it exactly (pure GL). A delivery return has
        // no money entry (its SALES_RETURN entry is inventory, handled below).
        if (!ret.deliveryNoteId) {
          const moneyEntries = await tx.select({ id: journalEntries.id }).from(journalEntries)
            .where(and(eq(journalEntries.organizationId, auth.orgId), eq(journalEntries.sourceType, "SALES_RETURN"), eq(journalEntries.sourceId, ret.id), eq(journalEntries.status, "POSTED")));
          for (const e of moneyEntries) await reverseEntry(tx, { orgId: auth.orgId, entryId: e.id, date: d, userId: auth.userId, reason: `إلغاء مرتجع ${ret.number}` });
        }

        // Inventory side (both branches): un-restock at the pinned batches' CURRENT cost,
        // then post ONE fresh GL entry driven by that re-posted totalCost — so GL matches
        // the stock ledger. The old code reverseEntry'd the inventory/COGS entry at the
        // ORIGINAL cost, which drifted from the ledger when the lot re-averaged.
        const moves = await tx.select({ id: stockMovements.id, itemId: stockMovements.itemId, quantity: stockMovements.quantity, unitCost: stockMovements.unitCost, type: stockMovements.type, warehouseId: stockMovements.warehouseId })
          .from(stockMovements).where(and(eq(stockMovements.organizationId, auth.orgId), eq(stockMovements.referenceType, "SALES_RETURN"), eq(stockMovements.referenceId, ret.id)));
        let invValue = 0;
        for (const m of moves) {
          const smb = await tx.select({ batchId: stockMovementBatches.batchId, quantity: stockMovementBatches.quantity }).from(stockMovementBatches).where(eq(stockMovementBatches.movementId, m.id));
          const r = await postStockMovement(tx, { orgId: auth.orgId, itemId: m.itemId, warehouseId: m.warehouseId, type: m.type === "IN" ? "OUT" : "IN", quantity: Number(m.quantity), unitCost: Number(m.unitCost), date: d, allocations: smb.map((s) => ({ batchId: s.batchId, quantity: Math.abs(Number(s.quantity)) })), referenceType: "SALES_RETURN_CANCEL", referenceId: ret.id, reason: `إلغاء مرتجع ${ret.number}` });
          invValue += r.totalCost;
        }
        invValue = round2(invValue);
        if (invValue > 0) {
          const A = await resolveAccountIds(auth.orgId, ["1104", "5101"]);
          if (A["1104"] && A["5101"]) {
            await postEntry(tx, {
              orgId: auth.orgId, date: d, sourceType: "SALES_RETURN_CANCEL", sourceId: ret.id,
              description: `عكس مخزون إلغاء مرتجع ${ret.number}`, journalType: "GENERAL", userId: auth.userId,
              lines: [
                { accountId: A["5101"], debit: invValue, credit: 0, description: `عكس ت.ب.م ${ret.number}` },
                { accountId: A["1104"], debit: 0, credit: invValue, description: `عكس إرجاع مخزون ${ret.number}` },
              ],
            });
          }
        }

        if (ret.deliveryNoteId) {
          // Delivery (stock) return: no AR impact — restore the order's deliveredQty instead.
          if (ret.salesOrderId) {
            const rLines = await tx.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity }).from(salesReturnLines).where(eq(salesReturnLines.salesReturnId, ret.id));
            const soLines = await tx.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId }).from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, ret.salesOrderId));
            const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
            for (const l of rLines) { const sol = soByItem.get(l.itemId); if (sol) await tx.update(salesOrderLines).set({ deliveredQty: sql`${salesOrderLines.deliveredQty} + ${Number(l.quantity)}` }).where(eq(salesOrderLines.id, sol.id)); }
            await recomputeAfterReturnReversal(tx, ret.salesOrderId);
          }
        } else if (ret.customerId) {
          await tx.update(customers).set({ balance: sql`${customers.balance} + ${total}` }).where(eq(customers.id, ret.customerId));
          // Mirror of confirmSalesReturnAction: it reduced the invoice's balanceDue,
          // so undoing the return has to put it back or the debt stays written off.
          if (ret.salesInvoiceId) {
            await tx.update(salesInvoices)
              .set({ balanceDue: sql`${salesInvoices.balanceDue} + ${total}` })
              .where(and(eq(salesInvoices.id, ret.salesInvoiceId), eq(salesInvoices.organizationId, auth.orgId)));
          }
          if (ret.salesInvoiceId && ret.salesOrderId) {
            const rLines = await tx.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity }).from(salesReturnLines).where(eq(salesReturnLines.salesReturnId, ret.id));
            const soLines = await tx.select({ id: salesOrderLines.id, itemId: salesOrderLines.itemId }).from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, ret.salesOrderId));
            const soByItem = new Map(soLines.map((l) => [l.itemId, l]));
            for (const l of rLines) {
              const sol = soByItem.get(l.itemId);
              if (sol) await tx.update(salesOrderLines).set({ invoicedQty: sql`LEAST(${salesOrderLines.quantity}, ${salesOrderLines.invoicedQty} + ${Number(l.quantity)})` }).where(eq(salesOrderLines.id, sol.id));
            }
            await recomputeAfterReturnReversal(tx, ret.salesOrderId);
          }
        }
        await tx.update(salesReturns).set({ status: "CANCELLED" }).where(eq(salesReturns.id, ret.id));
        await recordAudit(tx, { orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "SALES_RETURN", entityId: ret.id, entityNumber: ret.number, summary: `إلغاء مرتجع مبيعات ${ret.number}`, metadata: { total } });
      });
      revalidatePath("/sales/invoices");
      revalidatePath("/accounting/journal");
      return { ok: true };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر إلغاء المرتجع" };
    }
  });
}

const deliveryReturnSchema = z.object({
  deliveryNoteId: z.string().min(1, "اختر الإذن"),
  date: z.string().min(1, "التاريخ مطلوب"),
  notes: z.string().optional(),
  lines: z.array(lineSchema).min(1, "أضف بنداً واحداً على الأقل"),
});

/** Create a stock return from a delivery note as a DRAFT (salesReturns.deliveryNoteId). */
export async function createDeliveryReturnAction(input: unknown): Promise<SaveReturnState> {
  const auth = await authorizeErp("sales.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const parsed = deliveryReturnSchema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const { deliveryNoteId, date, notes, lines } = parsed.data;

    const [dn] = await db.select().from(deliveryNotes)
      .where(and(eq(deliveryNotes.id, deliveryNoteId), eq(deliveryNotes.organizationId, auth.orgId))).limit(1);
    if (!dn) return { error: "إذن الصرف غير موجود" };
    if (dn.status !== "DELIVERED" && dn.status !== "INVOICED") return { error: "لا يمكن الإرجاع من هذا الإذن" };
    if (!dn.customerId) return { error: "الإذن غير مرتبط بعميل" };

    // remaining = delivered − already returned (posted), per item.
    const dnLines = await db.select({ itemId: deliveryNoteLines.itemId, quantity: deliveryNoteLines.quantity })
      .from(deliveryNoteLines).where(eq(deliveryNoteLines.deliveryNoteId, dn.id));
    const deliveredByItem = new Map<string, number>();
    for (const l of dnLines) deliveredByItem.set(l.itemId, (deliveredByItem.get(l.itemId) ?? 0) + Number(l.quantity));
    const prior = await db.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity })
      .from(salesReturnLines).innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.salesReturnId))
      .where(and(eq(salesReturns.deliveryNoteId, dn.id), eq(salesReturns.status, "POSTED")));
    const returnedByItem = new Map<string, number>();
    for (const l of prior) returnedByItem.set(l.itemId, (returnedByItem.get(l.itemId) ?? 0) + Number(l.quantity));
    for (const l of lines) {
      const remaining = (deliveredByItem.get(l.itemId) ?? 0) - (returnedByItem.get(l.itemId) ?? 0);
      if (l.quantity > remaining + 1e-9) return { error: "الكمية المرتجعة أكبر من المتبقّي للصنف" };
    }

    const net = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const d = new Date(date);
    const number = await nextNumber(auth.orgId, d.getFullYear());
    try {
      const id = await db.transaction(async (tx) => {
        const [ret] = await tx.insert(salesReturns).values({
          organizationId: auth.orgId, number, date: d, status: "DRAFT",
          customerId: dn.customerId!, warehouseId: dn.warehouseId, deliveryNoteId: dn.id, salesOrderId: dn.salesOrderId,
          totalAmount: String(net), notes: notes || null,
        }).returning({ id: salesReturns.id });
        await tx.insert(salesReturnLines).values(lines.map((l) => ({
          salesReturnId: ret.id, itemId: l.itemId, quantity: String(l.quantity), unitPrice: String(l.unitPrice), totalAmount: String(round2(l.quantity * l.unitPrice)),
        })));
        return ret.id;
      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "SALES_RETURN", entityId: id, entityNumber: number, summary: `مرتجع إذن صرف ${dn.number} (مسودة)`, metadata: { net } });
      revalidatePath("/sales/deliveries");
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ المرتجع" };
    }
  });
}

export type SalesReturnsFilter = { q?: string; status?: string; channel?: string; disposition?: string; from?: string; to?: string; draftOnly?: boolean };

/**
 * Bulk confirm/delete DRAFT sales returns from the register. Reuses the single-item
 * actions (each re-opens its own scope and re-checks eligibility), so bulk-confirm
 * routes every return's stock by its stored disposition — a page of FBA returns is
 * posted with a damaged unit written off, not restocked as sellable. Ineligible rows
 * (non-DRAFT) are skipped, not failed. ids is the explicit selection (page-scoped).
 */
export async function bulkSalesReturnsAction(op: "confirm" | "delete", ids: string[]): Promise<ActionState & { count?: number }> {
  const auth = await authorizeErp(op === "confirm" ? "sales.confirm" : "sales.create");
  if ("error" in auth) return auth;
  const unique = [...new Set(ids)].filter(Boolean);
  if (unique.length === 0) return { error: "لم يتم تحديد أي مرتجع" };
  let count = 0;
  let lastError: string | undefined;
  for (const id of unique) {
    const r = op === "confirm" ? await confirmSalesReturnAction(id) : await deleteSalesReturnAction(id);
    if (r.ok) count++;
    else lastError = r.error;
  }
  if (count === 0) return { error: lastError ?? "تعذّر تنفيذ العملية على المحدّد" };
  revalidatePath("/sales/returns");
  return { ok: true, count };
}
