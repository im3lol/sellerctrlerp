"use server";

import { and, eq, inArray, ne, notInArray, or } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope } from "@/lib/db-scope";
import { revalidatePath } from "@/lib/safe-revalidate";
import {
  purchaseOrders, purchaseReceipts, purchaseInvoices, purchaseReturns, paymentVouchers, paymentLines,
  landedCostVouchers, landedCostVoucherLines,
} from "@/db/schema";
import { authorizeErp, type ActionState } from "@/lib/erp/action-auth";
import { goodsReceiptDependents } from "@/lib/erp/doc-dependents";
import { reversePaymentVoucherAction, deletePaymentVoucherAction } from "@/app/actions/erp/payments";
import { reversePurchaseReturnAction, deletePurchaseReturnAction } from "@/app/actions/erp/purchase-returns";
import { cancelLandedCostVoucherAction, deleteLandedCostVoucherAction } from "@/app/actions/erp/landed-costs";
import { cancelPurchaseInvoiceAction, deletePurchaseInvoiceAction } from "@/app/actions/erp/purchase-invoices";
import { cancelReceiptAction, deleteReceiptAction } from "@/app/actions/erp/goods-receipts";
import { cancelPurchaseOrderAction } from "@/app/actions/erp/purchase-orders";
import type { ChainBlocker } from "@/app/actions/erp/sales-order-chain";

export type PurchaseChainStepKind =
  | "payment-reverse" | "payment-delete"
  | "preturn-reverse" | "preturn-delete"
  | "landed-cancel" | "landed-delete"
  | "pinvoice-cancel" | "pinvoice-delete"
  | "grn-cancel" | "grn-delete"
  | "porder-cancel";

export type PurchaseChainStep = { kind: PurchaseChainStepKind; id: string; number: string };
export type PurchaseChainPlan = { orderNumber: string; steps: PurchaseChainStep[]; blockers: ChainBlocker[] };

const DEAD = ["CANCELLED", "REVERSED"];

/**
 * Everything hanging off a purchase order, in undo order: payments, returns,
 * landed costs, invoices, goods receipts, then the order. Anything shared with
 * another order (a payment or landed-cost voucher spanning several, an invoice
 * billing another order's receipt) or stock already sold is reported as a blocker
 * up front instead of half-undoing the chain.
 */
async function buildPlan(orgId: string, orderId: string): Promise<PurchaseChainPlan | null> {
  const [po] = await db.select({ id: purchaseOrders.id, number: purchaseOrders.number, status: purchaseOrders.status })
    .from(purchaseOrders).where(and(eq(purchaseOrders.id, orderId), eq(purchaseOrders.organizationId, orgId))).limit(1);
  if (!po) return null;

  const blockers: ChainBlocker[] = [];
  const steps: PurchaseChainStep[] = [];

  const grns = await db.select({ id: purchaseReceipts.id, number: purchaseReceipts.number, status: purchaseReceipts.status, inv: purchaseReceipts.purchaseInvoiceId })
    .from(purchaseReceipts)
    .where(and(eq(purchaseReceipts.organizationId, orgId), eq(purchaseReceipts.purchaseOrderId, po.id), notInArray(purchaseReceipts.status, DEAD)));
  const grnIds = grns.map((g) => g.id);
  const linkedInvIds = grns.map((g) => g.inv).filter((x): x is string => !!x);

  const invConds = [eq(purchaseInvoices.purchaseOrderId, po.id)];
  if (grnIds.length) invConds.push(inArray(purchaseInvoices.goodsReceiptId, grnIds));
  if (linkedInvIds.length) invConds.push(inArray(purchaseInvoices.id, linkedInvIds));
  const invs = await db.select({ id: purchaseInvoices.id, number: purchaseInvoices.number, status: purchaseInvoices.status })
    .from(purchaseInvoices)
    .where(and(eq(purchaseInvoices.organizationId, orgId), ne(purchaseInvoices.status, "CANCELLED"), or(...invConds)));
  const invIds = invs.map((i) => i.id);

  // An invoice that also billed another order's receipt can't be cancelled from here.
  if (invIds.length) {
    const foreign = await db.select({ number: purchaseReceipts.number, inv: purchaseReceipts.purchaseInvoiceId }).from(purchaseReceipts)
      .where(and(eq(purchaseReceipts.organizationId, orgId), inArray(purchaseReceipts.purchaseInvoiceId, invIds), ne(purchaseReceipts.purchaseOrderId, po.id)));
    for (const f of foreign) {
      const inv = invs.find((i) => i.id === f.inv);
      blockers.push({ text: "الفاتورة {0} تشمل استلامات أوامر أخرى — عالجها يدويًا أولاً", number: inv?.number ?? f.number });
    }
  }

  // Payments.
  if (invIds.length) {
    const viaHeader = await db.select({ id: paymentVouchers.id }).from(paymentVouchers)
      .where(and(eq(paymentVouchers.organizationId, orgId), inArray(paymentVouchers.purchaseInvoiceId, invIds)));
    const viaLines = await db.selectDistinct({ id: paymentLines.paymentVoucherId }).from(paymentLines)
      .where(inArray(paymentLines.purchaseInvoiceId, invIds));
    const pvIds = [...new Set([...viaHeader, ...viaLines].map((r) => r.id))];
    if (pvIds.length) {
      const pvs = await db.select({ id: paymentVouchers.id, number: paymentVouchers.number, status: paymentVouchers.status })
        .from(paymentVouchers)
        .where(and(eq(paymentVouchers.organizationId, orgId), inArray(paymentVouchers.id, pvIds), notInArray(paymentVouchers.status, DEAD)));
      const others = pvs.length
        ? await db.selectDistinct({ pv: paymentLines.paymentVoucherId }).from(paymentLines)
          .where(and(inArray(paymentLines.paymentVoucherId, pvs.map((p) => p.id)), notInArray(paymentLines.purchaseInvoiceId, invIds)))
        : [];
      const shared = new Set(others.map((o) => o.pv));
      for (const v of pvs) {
        if (shared.has(v.id)) blockers.push({ text: "سند الصرف {0} يغطي فواتير خارج هذا الأمر — عالجه يدويًا أولاً", number: v.number });
        else steps.push({ kind: v.status === "DRAFT" ? "payment-delete" : "payment-reverse", id: v.id, number: v.number });
      }
    }
  }

  // Returns to the supplier.
  const retConds = [eq(purchaseReturns.purchaseOrderId, po.id)];
  if (invIds.length) retConds.push(inArray(purchaseReturns.purchaseInvoiceId, invIds));
  if (grnIds.length) retConds.push(inArray(purchaseReturns.purchaseReceiptId, grnIds));
  const rets = await db.select({ id: purchaseReturns.id, number: purchaseReturns.number, status: purchaseReturns.status })
    .from(purchaseReturns)
    .where(and(eq(purchaseReturns.organizationId, orgId), notInArray(purchaseReturns.status, DEAD), or(...retConds)));
  for (const r of rets) steps.push({ kind: r.status === "DRAFT" ? "preturn-delete" : "preturn-reverse", id: r.id, number: r.number });

  // Landed-cost vouchers that loaded cost onto these receipts.
  if (grnIds.length) {
    const lcvs = await db.selectDistinct({ id: landedCostVouchers.id, number: landedCostVouchers.number, status: landedCostVouchers.status })
      .from(landedCostVoucherLines)
      .innerJoin(landedCostVouchers, eq(landedCostVouchers.id, landedCostVoucherLines.voucherId))
      .where(and(eq(landedCostVouchers.organizationId, orgId), ne(landedCostVouchers.status, "CANCELLED"), inArray(landedCostVoucherLines.purchaseReceiptId, grnIds)));
    const others = lcvs.length
      ? await db.selectDistinct({ v: landedCostVoucherLines.voucherId }).from(landedCostVoucherLines)
        .where(and(inArray(landedCostVoucherLines.voucherId, lcvs.map((l) => l.id)), notInArray(landedCostVoucherLines.purchaseReceiptId, grnIds)))
      : [];
    const shared = new Set(others.map((o) => o.v));
    for (const v of lcvs) {
      if (shared.has(v.id) && v.status !== "DRAFT") blockers.push({ text: "مستند تكاليف الاستيراد {0} موزّع على استلامات أوامر أخرى — عالجه يدويًا أولاً", number: v.number });
      else if (v.status !== "DRAFT") steps.push({ kind: "landed-cancel", id: v.id, number: v.number });
      else if (!shared.has(v.id)) steps.push({ kind: "landed-delete", id: v.id, number: v.number });
    }
  }

  for (const i of invs) steps.push({ kind: i.status === "DRAFT" ? "pinvoice-delete" : "pinvoice-cancel", id: i.id, number: i.number });

  // Received goods already sold/used block the receipt cancel — say so now.
  const planned = new Set(steps.map((s) => s.number));
  for (const g of grns) {
    if (g.status === "DRAFT") { steps.push({ kind: "grn-delete", id: g.id, number: g.number }); continue; }
    const deps = await goodsReceiptDependents(orgId, g.id);
    for (const d of deps) {
      if (!planned.has(d.number)) blockers.push({ text: "بضاعة الاستلام اتصرف منها: {0} — ألغِه أو اعمل مرتجع أولاً", number: `${g.number} ← ${d.label} ${d.number}` });
    }
    steps.push({ kind: "grn-cancel", id: g.id, number: g.number });
  }

  if (po.status !== "CANCELLED") steps.push({ kind: "porder-cancel", id: po.id, number: po.number });

  return { orderNumber: po.number, steps, blockers };
}

/** Preview of what «إلغاء السلسلة كلها» would undo on a purchase order. */
export async function getPurchaseOrderChainAction(orderId: string): Promise<ActionState & { plan?: PurchaseChainPlan }> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  return withOrgScope(auth.orgId, false, async () => {
    const plan = await buildPlan(auth.orgId, orderId);
    if (!plan) return { error: "الأمر غير موجود" };
    return { ok: true, plan };
  });
}

const RUN: Record<PurchaseChainStepKind, (id: string) => Promise<ActionState>> = {
  "payment-reverse": reversePaymentVoucherAction,
  "payment-delete": deletePaymentVoucherAction,
  "preturn-reverse": reversePurchaseReturnAction,
  "preturn-delete": deletePurchaseReturnAction,
  "landed-cancel": cancelLandedCostVoucherAction,
  "landed-delete": deleteLandedCostVoucherAction,
  "pinvoice-cancel": cancelPurchaseInvoiceAction,
  "pinvoice-delete": deletePurchaseInvoiceAction,
  "grn-cancel": cancelReceiptAction,
  "grn-delete": deleteReceiptAction,
  "porder-cancel": cancelPurchaseOrderAction,
};

/**
 * Undo the whole chain behind a purchase order, newest document first. Each step
 * commits on its own, so a failure leaves consistent books and a second press
 * resumes from where it stopped.
 */
export async function cancelPurchaseOrderChainAction(orderId: string): Promise<ActionState & { done?: number }> {
  const auth = await authorizeErp("purchases.confirm");
  if ("error" in auth) return auth;
  const plan = await withOrgScope(auth.orgId, false, () => buildPlan(auth.orgId, orderId));
  if (!plan) return { error: "الأمر غير موجود" };
  if (plan.blockers.length) return { error: plan.blockers.map((b) => b.text.replace("{0}", b.number)).join(" • ") };
  if (!plan.steps.length) return { error: "الأمر ملغي بالفعل" };

  let done = 0;
  for (const step of plan.steps) {
    const res = await RUN[step.kind](step.id);
    if (res.error) {
      revalidatePath("/purchases/orders");
      return { error: `اتلغى ${done} من ${plan.steps.length} ووقف عند ${step.number}: ${res.error}`, done };
    }
    done++;
  }
  for (const p of ["/purchases/orders", "/purchases/invoices", "/purchases/receipts", "/purchases/payments", "/purchases/returns", "/purchases/landed-costs"]) revalidatePath(p);
  return { ok: true, done };
}
