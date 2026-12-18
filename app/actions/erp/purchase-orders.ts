"use server";

import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { allocateOriginCosts } from "@/lib/erp/purchase-origin-costs";
import { round2 } from "@/lib/erp/money";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "@/lib/db";
import { nextDocumentNumber } from "@/lib/erp/sequence";
import { purchaseOrders, purchaseOrderLines, purchaseReceipts, suppliers, warehouses, materialRequests } from "@/db/schema";
import { recomputePurchaseOrderStatus } from "@/lib/erp/purchase-order";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { getBaseCurrencyCode, getLatestExchangeRate } from "@/lib/erp/currency";
import { validateRate, rateSourceOf } from "@/lib/erp/fx";
import { tryRecordAudit } from "@/lib/erp/audit";
import { catalogFromOrder } from "@/lib/erp/supplier-catalog";
import { approvalGate, approveDirectly, cancelApprovals } from "@/lib/erp/approvals";
import { cancelledDocReferences } from "@/lib/erp/doc-delete";
import { dependentsList } from "@/lib/erp/doc-dependents";
import { linkDocuments } from "@/lib/erp/links";

export type SaveOrderState = ActionState & { id?: string };

const lineSchema = z.object({
  itemId: z.string().min(1),
  quantity: z.coerce.number().positive("الكمية يجب أن تكون أكبر من صفر"),
  unitPrice: z.coerce.number().min(0),
  shippingPerUnit: z.coerce.number().min(0).default(0),
  discountAmount: z.coerce.number().min(0).default(0),
  taxAmount: z.coerce.number().min(0).default(0),
  exempt: z.coerce.boolean().default(false),
  // Which unit the line was typed in. `quantity`/`unitPrice` above already arrive in the
  // item's BASE unit (the form converts), so these two are display metadata only —
  // nothing downstream reads them to compute a number.
  uomId: z.string().optional(),
  uomFactor: z.coerce.number().positive().default(1),
});
const schema = z.object({
  supplierId: z.string().min(1, "اختر المورد"),
  warehouseId: z.string().min(1, "اختر المستودع"),
  date: z.string().min(1, "التاريخ مطلوب"),
  /** Promised delivery date — optional, and what the supplier scorecard measures against. */
  expectedDate: z.string().optional().nullable(),
  notes: z.string().optional(),
  // Document currency: line amounts arrive in THIS currency and are converted to base
  // (× exchange rate) before storing, so the GL/inventory stay base-only. Omitted = base.
  currencyCode: z.string().optional(),
  /**
   * The rate to price this order at. Omitted → the latest recorded system rate.
   * Given → a human chose it, which is the point: a rate is a judgement about a
   * day, and the person raising the order knows which day they mean better than a table
   * of the last few figures anyone happened to enter.
   */
  exchangeRate: z.coerce.number().positive().optional(),
  /** Set when the order was raised from an approved requisition — links them and closes it. */
  materialRequestId: z.string().optional(),
  /** Charges before goods leave the origin country; international freight stays in Landed Cost. */
  originCosts: z.array(z.object({
    kind: z.enum(["MARKETPLACE_TAX", "DOMESTIC_FREIGHT", "PREP", "OTHER", "DISCOUNT"]),
    description: z.string().trim().max(300).default(""), amount: z.coerce.number().min(0),
    allocationMethod: z.enum(["VALUE", "QUANTITY", "MANUAL"]).default("VALUE"),
    manual: z.record(z.string(), z.coerce.number().min(0)).default({}),
  })).default([]),
  lines: z.array(lineSchema).min(1, "أضف بنداً واحداً على الأقل"),
});
async function nextNumber(orgId: string, year: number): Promise<string> {
  return nextDocumentNumber(db, orgId, "PO", year);
}

type POParsed = z.infer<typeof schema>;

// Validate supplier + warehouse (org-scoped, IDOR guard), resolve the document currency,
// and convert every line amount to base currency — shared by create + update so the FX
// math never diverges. Returns {error} or the fully computed header + line values (base).
async function resolvePurchaseOrderValues(orgId: string, data: POParsed) {
  const [sup] = await db.select({ id: suppliers.id }).from(suppliers)
    .where(and(eq(suppliers.id, data.supplierId), eq(suppliers.organizationId, orgId))).limit(1);
  if (!sup) return { error: "المورد غير موجود في هذه المؤسسة" };
  const [wh] = await db.select({ id: warehouses.id }).from(warehouses)
    .where(and(eq(warehouses.id, data.warehouseId), eq(warehouses.organizationId, orgId))).limit(1);
  if (!wh) return { error: "المستودع غير موجود في هذه المؤسسة" };

  const d = new Date(data.date);
  // Foreign currency: line amounts arrive in the document currency; convert to base (EGP)
  // once here so everything downstream (inventory valuation, GL) stays base-only.
  const baseCode = await getBaseCurrencyCode(orgId);
  const code = (data.currencyCode ?? baseCode).toUpperCase();
  const isForeign = code !== baseCode.toUpperCase();
  const manual = data.exchangeRate && data.exchangeRate > 0 ? data.exchangeRate : null;
  if (manual) {
    const bad = validateRate(manual);
    if (bad) return { error: bad };
  }
  // Latest recorded purchase rate, also used by the form. Historical GL readers
  // retain their separate as-of-date lookup.
  const auto = isForeign ? await getLatestExchangeRate(orgId, code, baseCode) : 1;
  const rate = !isForeign ? 1 : (manual ?? auto);
  // "Manual" means a human chose a different number, not merely that the form posted the
  // field. Deciding it here rather than trusting a flag from the client keeps the answer
  // true for an API caller too.
  const rateSource = isForeign ? rateSourceOf(manual, auto) : "AUTO";
  if (isForeign && rate <= 0) return { error: `لا يوجد سعر صرف مسجّل لـ${code} — أضِفه من الإعدادات ← العملات، أو اكتب السعر يدوياً` };
  let computed;
  try { computed = allocateOriginCosts(data.lines, data.originCosts, rate); }
  catch (e) { return { error: e instanceof Error ? e.message : "تعذّر توزيع المصاريف" }; }
  const originTotal = data.originCosts.reduce((sum, c) => sum + (c.kind === "DISCOUNT" ? -c.amount : c.amount), 0);
  const foreignTotal = round2(data.lines.reduce((sum, l) => sum + l.quantity * (l.unitPrice + l.shippingPerUnit) - l.discountAmount + l.taxAmount, 0) + originTotal);
  const subtotal = round2(computed.reduce((sum, l) => sum + l.quantity * l.unitPrice, 0));
  const shippingAmount = round2(computed.reduce((sum, l) => sum + l.quantity * l.shippingPerUnit, 0));
  const discountAmount = round2(computed.reduce((sum, l) => sum + l.discountAmount, 0));
  const taxAmount = round2(computed.reduce((sum, l) => sum + l.taxAmount, 0));
  const totalAmount = round2(subtotal + shippingAmount - discountAmount + taxAmount);
  return { values: { d, code, rate, rateSource, isForeign, foreignTotal, computed, subtotal, shippingAmount, discountAmount, taxAmount, totalAmount } };
}

type POComputedLine = { itemId: string; quantity: number; unitPrice: number; shippingPerUnit: number; discountAmount: number; taxAmount: number; exempt: boolean; totalAmount: number; uomId?: string; uomFactor?: number };
const poLineRows = (parentId: string, computed: POComputedLine[]) =>
  computed.map((l) => ({
    purchaseOrderId: parentId, itemId: l.itemId, quantity: String(l.quantity), unitPrice: String(l.unitPrice),
    shippingPerUnit: String(l.shippingPerUnit), discountAmount: String(l.discountAmount), taxAmount: String(l.taxAmount), isTaxExempt: l.exempt, totalAmount: String(l.totalAmount),
    uomId: l.uomId || null, uomFactor: l.uomFactor != null ? String(l.uomFactor) : null,
  }));

/** Create a purchase order as DRAFT (no effect until confirmed). */
export async function createPurchaseOrderAction(input: unknown): Promise<SaveOrderState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const r = await resolvePurchaseOrderValues(auth.orgId, parsed.data);
    if ("error" in r) return { error: r.error };
    const { d, code, rate, rateSource, isForeign, foreignTotal, computed, subtotal, shippingAmount, discountAmount, taxAmount, totalAmount } = r.values;
    const { supplierId, warehouseId, notes } = parsed.data;

    const number = await nextNumber(auth.orgId, d.getFullYear());

    try {
      const id = await db.transaction(async (tx) => {
        const [po] = await tx.insert(purchaseOrders).values({
          organizationId: auth.orgId, number, supplierId, warehouseId, date: d, status: "DRAFT",
          expectedDate: parsed.data.expectedDate ? new Date(parsed.data.expectedDate) : null,
          subtotal: String(subtotal), shippingAmount: String(shippingAmount), discountAmount: String(discountAmount), taxAmount: String(taxAmount),
          totalAmount: String(totalAmount), notes: notes || null,
          originCostInput: { lines: parsed.data.lines, costs: parsed.data.originCosts },
          currencyCode: code, exchangeRate: String(rate), rateSource, foreignAmount: isForeign ? String(foreignTotal) : null,
        }).returning({ id: purchaseOrders.id });
        await tx.insert(purchaseOrderLines).values(poLineRows(po.id, computed));


        // Close the requisition and record the link, so it can't raise a second order
        // and the two documents point at each other from now on.
        if (parsed.data.materialRequestId) {
          const closed = await tx.update(materialRequests)
            .set({ status: "ORDERED", updatedAt: new Date() })
            .where(and(eq(materialRequests.id, parsed.data.materialRequestId), eq(materialRequests.organizationId, auth.orgId), eq(materialRequests.status, "APPROVED")))
            .returning({ number: materialRequests.number });
          if (closed.length) {
            await linkDocuments(tx, {
              orgId: auth.orgId, fromType: "MATERIAL_REQUEST", fromId: parsed.data.materialRequestId, fromNumber: closed[0].number,
              toType: "PURCHASE_ORDER", toId: po.id, toNumber: number, relation: "FULFILLS",
            });
          }
        }
        return po.id;
      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CREATE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: number, summary: `إنشاء أمر شراء ${number} (مسودة)`, metadata: { total: totalAmount } });
      revalidatePath("/purchases/orders");
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error && e.message.includes("unique") ? "رقم الأمر مستخدم — أعد المحاولة" : "تعذّر حفظ الأمر" };
    }
  });
}

/** Edit a DRAFT purchase order in place: replace its lines + header, keep the number.
 *  Only DRAFT is editable (no stock/GL yet) — mirrors the delete guard. */
export async function updatePurchaseOrderAction(id: string, input: unknown): Promise<SaveOrderState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;

  return withOrgScope(auth.orgId, false, async () => {
    const parsed = schema.safeParse(input);
    if (!parsed.success) return { error: parsed.error.issues[0].message };
    const [existing] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number, originCostInput: purchaseOrders.originCostInput }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!existing) return { error: "الأمر غير موجود" };
    if (existing.originCostInput?.costs.length && (!input || typeof input !== "object" || !("originCosts" in input))) return { error: "هذا الأمر يحتوي على توزيع مصاريف — عدّله من واجهة أوامر الشراء المحدّثة حتى لا تضيع المصاريف" };
    if (existing.status !== "DRAFT") return { error: "لا يمكن تعديل أمر مؤكّد — أعِد فتحه كمسودة أولاً" };

    const r = await resolvePurchaseOrderValues(auth.orgId, parsed.data);
    if ("error" in r) return { error: r.error };
    const { d, code, rate, rateSource, isForeign, foreignTotal, computed, subtotal, shippingAmount, discountAmount, taxAmount, totalAmount } = r.values;
    const { supplierId, warehouseId, notes } = parsed.data;

    try {
      await db.transaction(async (tx) => {
        // Re-check the status under a row lock: «تأكيد» can land between the read above
        // and here, and rewriting a confirmed order's lines would leave the documents
        // built from it (GRN, invoice) describing quantities nobody ever approved.
        const [live] = await tx.select({ status: purchaseOrders.status }).from(purchaseOrders)
          .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1).for("update");
        if (live?.status !== "DRAFT") throw new Error("لا يمكن تعديل أمر مؤكّد — أعِد فتحه كمسودة أولاً");
        await tx.update(purchaseOrders).set({
          supplierId, warehouseId, date: d,
          expectedDate: parsed.data.expectedDate ? new Date(parsed.data.expectedDate) : null,
          subtotal: String(subtotal), shippingAmount: String(shippingAmount), discountAmount: String(discountAmount), taxAmount: String(taxAmount),
          totalAmount: String(totalAmount), notes: notes || null,
          originCostInput: { lines: parsed.data.lines, costs: parsed.data.originCosts },
          currencyCode: code, exchangeRate: String(rate), rateSource, foreignAmount: isForeign ? String(foreignTotal) : null, updatedAt: new Date(),
          // An approval covers the order as it was approved — an edit needs a fresh one.
          approvedBy: null, approvedAt: null,
        }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId)));
        await tx.delete(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id));
        await tx.insert(purchaseOrderLines).values(poLineRows(id, computed));


      });
      await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: existing.number, summary: `تعديل أمر شراء ${existing.number} (مسودة)`, metadata: { total: totalAmount } });
      revalidatePath("/purchases/orders");
      revalidatePath(`/purchases/orders/${encodeURIComponent(existing.number)}`);
      return { ok: true, id };
    } catch (e) {
      return { error: e instanceof Error ? e.message : "تعذّر حفظ التعديل" };
    }
  });
}

/** Confirm a DRAFT purchase order (approval only — no stock/GL). Above the company's
 *  approval threshold it goes to a manager first (lib/erp/approvals.ts). */
export async function confirmPurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number, total: purchaseOrders.totalAmount }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "DRAFT") return { error: "الأمر مؤكّد بالفعل" };

    const total = Number(po.total);
    const gate = await approvalGate({ ...auth, entityId: id, entityNumber: po.number, amount: total, facts: { docType: "PURCHASE_ORDER", total } });
    if ("error" in gate) {
      revalidatePath(`/purchases/orders/${encodeURIComponent(po.number)}`);
      return { error: gate.error };
    }

    // Compare-and-swap on the status the checks above were made against, so a concurrent
    // edit/cancel/confirm can't slip in between the read and this write.
    const done = await db.update(purchaseOrders).set({ status: "CONFIRMED" })
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId), eq(purchaseOrders.status, "DRAFT")))
      .returning({ id: purchaseOrders.id });
    if (!done.length) return { error: "تغيّرت حالة الأمر — حدّث الصفحة" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CONFIRM", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `تأكيد أمر شراء ${po.number}` });
    await catalogFromOrder(auth.orgId, id);
    revalidatePath("/purchases/orders");
    revalidatePath(`/purchases/orders/${encodeURIComponent(po.number)}`);
    return { ok: true };
  });
}

/** Approve a DRAFT purchase order so it can be confirmed (spending control). Needs
 *  approvals.decide — it used to need only purchases.confirm, which the purchasing role
 *  holds, so a buyer could approve their own spend. */
export async function approvePurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("approvals.decide");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number, total: purchaseOrders.totalAmount }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "DRAFT") return { error: "لا يمكن اعتماد أمر مؤكّد" };
    const total = Number(po.total);
    const r = await approveDirectly({ ...auth, entityId: id, entityNumber: po.number, amount: total, facts: { docType: "PURCHASE_ORDER", total } });
    if ("error" in r) return { error: r.error };
    revalidatePath("/purchases/orders");
    revalidatePath(`/purchases/orders/${encodeURIComponent(po.number)}`);
    return { ok: true };
  });
}

/** Delete a DRAFT order, or a CANCELLED order that isn't linked to any goods receipt. */
export async function deletePurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.create");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "DRAFT" && po.status !== "CANCELLED") return { error: "يمكن حذف مسودة أو أمر ملغى فقط — أكّد الإلغاء أولاً" };
    if (po.status === "CANCELLED") {
      // Name what is holding it, rather than a vague "it's linked to something".
      const refs = await cancelledDocReferences(auth.orgId, "purchaseOrder", id);
      if (refs.length) return { error: `لا يمكن حذف أمر الشراء — لا يزال مرتبطاً بـ: ${dependentsList(refs)}. عالِج هذه المستندات أولاً.` };
    }
    const gone = await db.delete(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId), eq(purchaseOrders.status, po.status)))
      .returning({ id: purchaseOrders.id });
    if (!gone.length) return { error: "تغيّرت حالة الأمر — حدّث الصفحة" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "DELETE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `حذف أمر شراء ${po.number}` });
    await cancelApprovals(auth.orgId, "PURCHASE_ORDER", id);
    revalidatePath("/purchases/orders");
    return { ok: true };
  });
}

/*
 * The direct order → invoice shortcut was REMOVED on purpose: it skipped إذن الاستلام
 * and let the invoice post stock itself, so the same goods could take two different
 * costing paths and landed costs had nothing to attach to. There is now exactly one
 * purchase cycle: أمر شراء ← إذن استلام ← فاتورة. Billing starts from a confirmed
 * receipt (convertReceiptToInvoiceAction) — see postPurchaseInvoiceAction's guard.
 */

/** Cancel a purchase order (only before it is invoiced). */
export async function cancelPurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status === "INVOICED") return { error: "الأمر محوّل لفاتورة — ألغِ الفاتورة ثم إذن الاستلام أولاً" };
    // See cancelSalesOrderAction: blocking INVOICED alone lets a part-received order
    // (which never reaches INVOICED) be cancelled while carrying posted stock.
    const moved = await db.select({ r: purchaseOrderLines.receivedQty, inv: purchaseOrderLines.invoicedQty })
      .from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id));
    if (moved.some((l) => Number(l.r) > 0 || Number(l.inv) > 0)) {
      return { error: "الأمر مستلم/مفوتر جزئيًا — اعكس الاستلام أو أنشئ مرتجعًا بدل الإلغاء" };
    }
    const cancelled = await db.update(purchaseOrders).set({ status: "CANCELLED" })
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId), eq(purchaseOrders.status, po.status)))
      .returning({ id: purchaseOrders.id });
    if (!cancelled.length) return { error: "تغيّرت حالة الأمر — حدّث الصفحة" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `إلغاء أمر شراء ${po.number}` });
    revalidatePath("/purchases/orders");
    return { ok: true };
  });
}

/**
 * Close a confirmed or part-received order: the rest will not come, but nothing is
 * undone. Receipts already confirmed keep their stock and entries and can still be
 * invoiced; the order just stops expecting more. A draft receipt would be confirmable
 * against a closed order, so it has to be confirmed or deleted first.
 */
export async function closePurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "CONFIRMED" && po.status !== "PARTIALLY_RECEIVED") return { error: "يمكن إغلاق أمر مؤكّد أو مستلم جزئيًا فقط" };
    const drafts = await db.select({ number: purchaseReceipts.number }).from(purchaseReceipts)
      .where(and(eq(purchaseReceipts.organizationId, auth.orgId), eq(purchaseReceipts.purchaseOrderId, id), eq(purchaseReceipts.status, "DRAFT")));
    if (drafts.length) return { error: `فيه إذن استلام مسودة على الأمر (${drafts.map((d) => d.number).join("، ")}) — أكّده أو احذفه قبل الإغلاق` };
    const closed = await db.update(purchaseOrders).set({ status: "CLOSED" })
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId), eq(purchaseOrders.status, po.status)))
      .returning({ id: purchaseOrders.id });
    if (!closed.length) return { error: "تغيّرت حالة الأمر — حدّث الصفحة" };
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `إغلاق أمر شراء ${po.number} — إيقاف استلام الكمية المتبقية` });
    revalidatePath("/purchases/orders");
    return { ok: true };
  });
}

/** Reopen a closed order: its status goes back to what its lines say. */
export async function reopenPurchaseOrderAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "CLOSED") return { error: "الأمر غير مغلق" };
    await db.transaction(async (tx) => {
      await tx.update(purchaseOrders).set({ status: "CONFIRMED" }).where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.status, "CLOSED")));
      await recomputePurchaseOrderStatus(tx, id);
    });
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "UPDATE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `إعادة فتح أمر شراء ${po.number} بعد الإغلاق` });
    revalidatePath("/purchases/orders");
    return { ok: true };
  });
}

/**
 * Bulk confirm / cancel / delete selected purchase orders. Each id is checked
 * against the op's precondition (confirm/delete need DRAFT; cancel needs a
 * non-invoiced, non-cancelled order) and skipped otherwise. Returns how many
 * actually changed.
 */
export async function bulkPurchaseOrdersAction(op: "confirm" | "cancel" | "delete", ids: string[]): Promise<ActionState & { count?: number; skipped?: string[] }> {
  const auth = await authorizeErp(op === "delete" ? "purchases.create" : "purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    if (!ids.length) return { error: "لم تحدّد أي أمر" };

    let count = 0;
    const skipped: string[] = [];
    for (const id of ids) {
      const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
        .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
      if (!po) continue;
      if (op === "confirm" && po.status === "DRAFT") {
        const r = await confirmPurchaseOrderAction(id);
        if (r.ok) count++;
        else skipped.push(`${po.number}: ${r.error}`);
      } else if (op === "cancel" && po.status !== "INVOICED" && po.status !== "CANCELLED") {
        // Same guard as cancelPurchaseOrderAction: a part-received/part-invoiced order
        // carries posted stock/GRNI a cancel does not reverse — skip it, don't cancel.
        const moved = await db.select({ r: purchaseOrderLines.receivedQty, inv: purchaseOrderLines.invoicedQty })
          .from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id));
        if (moved.some((l) => Number(l.r) > 0 || Number(l.inv) > 0)) continue;
        await db.update(purchaseOrders).set({ status: "CANCELLED" }).where(eq(purchaseOrders.id, id));
        await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "CANCEL", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `إلغاء أمر شراء ${po.number}` });
        count++;
      } else if (op === "delete" && po.status === "DRAFT") {
        await db.delete(purchaseOrders).where(eq(purchaseOrders.id, id));
        await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "DELETE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `حذف مسودة أمر شراء ${po.number}` });
        count++;
      }
    }
    revalidatePath("/purchases/orders");
    return { ok: true, count, skipped };
  });
}

/** Reopen a CONFIRMED purchase order back to DRAFT (only when nothing received/invoiced). */
export async function revertPurchaseOrderToDraftAction(id: string): Promise<ActionState> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const [po] = await db.select({ status: purchaseOrders.status, number: purchaseOrders.number }).from(purchaseOrders)
      .where(and(eq(purchaseOrders.id, id), eq(purchaseOrders.organizationId, auth.orgId))).limit(1);
    if (!po) return { error: "الأمر غير موجود" };
    if (po.status !== "CONFIRMED") return { error: "يمكن إعادة فتح أمر مؤكّد فقط" };
    const lines = await db.select({ r: purchaseOrderLines.receivedQty, inv: purchaseOrderLines.invoicedQty })
      .from(purchaseOrderLines).where(eq(purchaseOrderLines.purchaseOrderId, id));
    if (lines.some((l) => Number(l.r) > 0 || Number(l.inv) > 0)) return { error: "اعكس الاستلام/الفاتورة أولاً قبل إعادة فتح الأمر" };
    await db.update(purchaseOrders).set({ status: "DRAFT" }).where(eq(purchaseOrders.id, id));
    await tryRecordAudit({ orgId: auth.orgId, userId: auth.userId, action: "REVERSE", entityType: "PURCHASE_ORDER", entityId: id, entityNumber: po.number, summary: `إعادة فتح أمر شراء ${po.number} كمسودة` });
    revalidatePath("/purchases/orders");
    revalidatePath(`/purchases/orders/${encodeURIComponent(po.number)}`);
    return { ok: true };
  });
}

