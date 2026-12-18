"use server";

import { and, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import { salesOrders, deliveryNotes, salesInvoices, salesReturns, receiptVouchers, receiptLines, posSaleRefs } from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { reverseSalesReturnAction, deleteSalesReturnAction } from "@/app/actions/erp/sales-returns";
import { reverseReceiptVoucherAction, deleteReceiptVoucherAction } from "@/app/actions/erp/receipts";
import { cancelSalesInvoiceAction, deleteSalesInvoiceAction } from "@/app/actions/erp/sales-invoices";
import { cancelDeliveryAction, deleteDeliveryAction } from "@/app/actions/erp/deliveries";
import { cancelSalesOrderAction } from "@/app/actions/erp/sales-orders";

export type ChainStepKind =
  | "return-reverse" | "return-delete"
  | "receipt-reverse" | "receipt-delete"
  | "invoice-cancel" | "invoice-delete"
  | "delivery-cancel" | "delivery-delete"
  | "order-cancel";

export type ChainStep = { kind: ChainStepKind; id: string; number: string };
export type ChainBlocker = { text: string; number: string };
export type ChainPlan = { orderNumber: string; steps: ChainStep[]; blockers: ChainBlocker[] };

const DEAD = ["CANCELLED", "REVERSED"];

/**
 * Everything hanging off a sales order, in the order it has to be undone: returns,
 * then receipts, then invoices, then deliveries, then the order itself (last made,
 * first undone). Each step is one of the existing per-document cancel/reverse
 * actions, so the accounting and stock rules stay in one place.
 */
async function buildPlan(orgId: string, orderId: string): Promise<ChainPlan | null> {
  const [so] = await db.select({ id: salesOrders.id, number: salesOrders.number, status: salesOrders.status })
    .from(salesOrders).where(and(eq(salesOrders.id, orderId), eq(salesOrders.organizationId, orgId))).limit(1);
  if (!so) return null;

  const blockers: ChainBlocker[] = [];
  const steps: ChainStep[] = [];

  const dns = await db.select({ id: deliveryNotes.id, number: deliveryNotes.number, status: deliveryNotes.status, inv: deliveryNotes.salesInvoiceId })
    .from(deliveryNotes)
    .where(and(eq(deliveryNotes.organizationId, orgId), eq(deliveryNotes.salesOrderId, so.id), notInArray(deliveryNotes.status, DEAD)));
  const dnIds = dns.map((d) => d.id);
  const linkedInvIds = dns.map((d) => d.inv).filter((x): x is string => !!x);

  const invConds = [eq(salesInvoices.salesOrderId, so.id)];
  if (dnIds.length) invConds.push(inArray(salesInvoices.deliveryNoteId, dnIds));
  if (linkedInvIds.length) invConds.push(inArray(salesInvoices.id, linkedInvIds));
  const invs = await db.select({ id: salesInvoices.id, number: salesInvoices.number, status: salesInvoices.status, paid: salesInvoices.paidAmount, refunded: salesInvoices.refundedAmount })
    .from(salesInvoices)
    .where(and(eq(salesInvoices.organizationId, orgId), ne(salesInvoices.status, "CANCELLED"), or(...invConds)));
  const invIds = invs.map((i) => i.id);

  // Returns (last in the chain).
  const retConds = [eq(salesReturns.salesOrderId, so.id)];
  if (invIds.length) retConds.push(inArray(salesReturns.salesInvoiceId, invIds));
  if (dnIds.length) retConds.push(inArray(salesReturns.deliveryNoteId, dnIds));
  const rets = await db.select({ id: salesReturns.id, number: salesReturns.number, status: salesReturns.status, channel: salesReturns.channel })
    .from(salesReturns)
    .where(and(eq(salesReturns.organizationId, orgId), notInArray(salesReturns.status, DEAD), or(...retConds)));
  for (const r of rets) {
    if (r.status === "DRAFT") steps.push({ kind: "return-delete", id: r.id, number: r.number });
    else if (r.channel) blockers.push({ text: "مرتجع منصة {0} — اعكسه من شاشة مرتجعات المنصّة أولاً", number: r.number });
    else steps.push({ kind: "return-reverse", id: r.id, number: r.number });
  }

  // Receipts against the invoices.
  if (invIds.length) {
    const viaHeader = await db.select({ id: receiptVouchers.id }).from(receiptVouchers)
      .where(and(eq(receiptVouchers.organizationId, orgId), inArray(receiptVouchers.salesInvoiceId, invIds)));
    const viaLines = await db.selectDistinct({ id: receiptLines.receiptVoucherId }).from(receiptLines)
      .where(inArray(receiptLines.salesInvoiceId, invIds));
    const rvIds = [...new Set([...viaHeader, ...viaLines].map((r) => r.id))];
    if (rvIds.length) {
      const rvs = await db.select({ id: receiptVouchers.id, number: receiptVouchers.number, status: receiptVouchers.status })
        .from(receiptVouchers)
        .where(and(eq(receiptVouchers.organizationId, orgId), inArray(receiptVouchers.id, rvIds), notInArray(receiptVouchers.status, DEAD)));
      const others = rvs.length
        ? await db.selectDistinct({ rv: receiptLines.receiptVoucherId }).from(receiptLines)
          .where(and(inArray(receiptLines.receiptVoucherId, rvs.map((r) => r.id)), notInArray(receiptLines.salesInvoiceId, invIds)))
        : [];
      const shared = new Set(others.map((o) => o.rv));
      for (const v of rvs) {
        if (shared.has(v.id)) blockers.push({ text: "سند القبض {0} يغطي فواتير خارج هذا الأمر — عالجه يدويًا أولاً", number: v.number });
        else steps.push({ kind: v.status === "DRAFT" ? "receipt-delete" : "receipt-reverse", id: v.id, number: v.number });
      }
    }

    const pos = await db.select({ inv: posSaleRefs.salesInvoiceId }).from(posSaleRefs)
      .where(and(eq(posSaleRefs.organizationId, orgId), inArray(posSaleRefs.salesInvoiceId, invIds)));
    const posSet = new Set(pos.map((p) => p.inv));
    const hasReceipts = steps.some((s) => s.kind === "receipt-reverse");
    for (const i of invs) {
      if (posSet.has(i.id)) blockers.push({ text: "الفاتورة {0} بيع نقطة بيع — استخدم مرتجع بيع", number: i.number });
      else if (!hasReceipts && (Number(i.paid) > 0.004 || Number(i.refunded) > 0.004)) {
        blockers.push({ text: "الفاتورة {0} محصّلة من تسوية منصة — استخدم مرتجع بيع", number: i.number });
      }
    }
  }

  for (const i of invs) steps.push({ kind: i.status === "DRAFT" ? "invoice-delete" : "invoice-cancel", id: i.id, number: i.number });
  for (const d of dns) steps.push({ kind: d.status === "DRAFT" ? "delivery-delete" : "delivery-cancel", id: d.id, number: d.number });
  if (so.status !== "CANCELLED") steps.push({ kind: "order-cancel", id: so.id, number: so.number });

  return { orderNumber: so.number, steps, blockers };
}

/** Preview of what «إلغاء السلسلة كلها» would undo, for the confirm dialog. */
export async function getSalesOrderChainAction(orderId: string): Promise<ActionState & { plan?: ChainPlan }> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const plan = await buildPlan(auth.orgId, orderId);
    if (!plan) return { error: "الأمر غير موجود" };
    return { ok: true, plan };
  });
}

const RUN: Record<ChainStepKind, (id: string) => Promise<ActionState>> = {
  "return-reverse": reverseSalesReturnAction,
  "return-delete": deleteSalesReturnAction,
  "receipt-reverse": reverseReceiptVoucherAction,
  "receipt-delete": deleteReceiptVoucherAction,
  "invoice-cancel": cancelSalesInvoiceAction,
  "invoice-delete": deleteSalesInvoiceAction,
  "delivery-cancel": cancelDeliveryAction,
  "delivery-delete": deleteDeliveryAction,
  "order-cancel": cancelSalesOrderAction,
};

/**
 * Undo the whole chain behind a sales order, newest document first. Each step is
 * its own committed cancel, so if one fails the earlier ones stay done and the
 * books are still consistent; pressing the button again picks up from there.
 */
export async function cancelSalesOrderChainAction(orderId: string): Promise<ActionState & { done?: number }> {
  const auth = await authorizeErp("sales.confirm");
  if ("error" in auth) return auth;
  const plan = await withOrgScope(auth.orgId, false, () => buildPlan(auth.orgId, orderId));
  if (!plan) return { error: "الأمر غير موجود" };
  if (plan.blockers.length) return { error: plan.blockers.map((b) => b.text.replace("{0}", b.number)).join(" • ") };
  if (!plan.steps.length) return { error: "الأمر ملغي بالفعل" };

  let done = 0;
  for (const step of plan.steps) {
    const res = await RUN[step.kind](step.id);
    if (res.error) {
      revalidatePath("/sales/orders");
      return { error: `اتلغى ${done} من ${plan.steps.length} ووقف عند ${step.number}: ${res.error}`, done };
    }
    done++;
  }
  revalidatePath("/sales/orders");
  revalidatePath("/sales/invoices");
  revalidatePath("/sales/deliveries");
  revalidatePath("/sales/receipts");
  return { ok: true, done };
}
