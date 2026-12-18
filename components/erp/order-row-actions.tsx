"use client";

import { useTransition, type ReactNode } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import {
  confirmSalesOrderAction, convertSalesOrderToInvoiceAction, cancelSalesOrderAction, deleteSalesOrderAction, revertSalesOrderToDraftAction, closeSalesOrderAction, reopenSalesOrderAction,
} from "@/app/actions/erp/sales-orders";
import {
  confirmPurchaseOrderAction, cancelPurchaseOrderAction, deletePurchaseOrderAction, revertPurchaseOrderToDraftAction, approvePurchaseOrderAction, closePurchaseOrderAction, reopenPurchaseOrderAction,
} from "@/app/actions/erp/purchase-orders";
import { fulfillOrderAction } from "@/app/actions/erp/fulfillment";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm, doneAsQuestion } from "@/components/erp/confirm";
import { confirmPurge } from "@/components/erp/purge-confirm";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { useOrderChainCancel } from "@/components/erp/use-order-chain-cancel";

/** Statuses where something already hangs off the order, so «cancel the whole chain» applies. */
const CHAIN_STATUSES = new Set(["PARTIALLY_DELIVERED", "PARTIALLY_RECEIVED", "DELIVERED", "RECEIVED", "INVOICED", "CLOSED"]);

/**
 * A sales/purchase order's header actions: the next workflow step as a visible button,
 * everything else (print included) in the «إجراءات» menu.
 */
export function OrderRowActions({
  orderId,
  type,
  status,
  canManage,
  canChain = false,
  printHref,
  poNeedsApproval,
  poApproved,
}: {
  orderId: string;
  type: "sales" | "purchase";
  status: string;
  canManage: boolean;
  /** sales.confirm / purchases.confirm — may undo the whole chain behind the order. */
  canChain?: boolean;
  printHref?: string;
  poNeedsApproval?: boolean;
  poApproved?: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const chain = useOrderChainCancel(orderId, type);
  const busy = pending || chain.pending;

  const isSales = type === "sales";
  const invoiceDest = isSales ? "/sales/invoices" : "/purchases/invoices";
  const fulfillPath = isSales ? `/sales/orders/${orderId}/deliver` : `/purchases/orders/${orderId}/receive`;

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string, purgeLabel?: string) => {
    void (async () => {
      if (!(await (purgeLabel ? confirmPurge(purgeLabel) : confirm({ danger: /حذف|إلغاء/.test(ok), description: doneAsQuestion(ok) })))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  // Closing stops the rest of the order without undoing what already moved; the
  // dialog says exactly that, since it is easy to mistake for cancelling.
  const closeOrder = () =>
    void (async () => {
      if (!(await confirm({ title: t("إغلاق الأمر"), description: t(isSales ? "إغلاق الأمر يوقف تسليم الكمية المتبقية ويحرّر المخزون المحجوز لها، وما تم تسليمه يبقى كما هو. تقدر تعيد فتح الأمر بعدين." : "إغلاق الأمر يوقف استلام الكمية المتبقية، وما تم استلامه يبقى كما هو ويمكن فوترته. تقدر تعيد فتح الأمر بعدين."), confirmText: t("أغلق الأمر") }))) return;
      start(async () => {
        const r = await (isSales ? closeSalesOrderAction(orderId) : closePurchaseOrderAction(orderId));
        if (r.ok) { toast.success("تم إغلاق الأمر"); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();

  /**
   * Confirming a sales order can bounce off the customer's credit limit. When the caller
   * is finance the action says so (creditBlocked) and a second, explicit confirmation
   * puts it through — the override is a deliberate act, and the audit trail records it.
   */
  const confirmSales = () =>
    void (async () => {
      if (!(await confirm({ description: t("تأكيد الأمر؟") }))) return;
      start(async () => {
        const r = await confirmSalesOrderAction(orderId);
        if (r.ok) { toast.success("تم تأكيد الأمر"); router.refresh(); return; }
        if (!r.creditBlocked) { toast.error(r.error ?? t("تعذّر التنفيذ")); return; }
        const go = await confirm({
          danger: true,
          title: t("تجاوز حد الائتمان"),
          description: `${r.error ? t(r.error) : ""}

${t("التأكيد هيتسجّل في سجل المراجعة كتجاوز باعتماد مالي.")}`,
          confirmText: t("أكّد رغم التجاوز"),
          cancelText: t("رجوع"),
        });
        if (!go) return;
        start(async () => {
          const r2 = await confirmSalesOrderAction(orderId, { overrideCredit: true });
          if (r2.ok) { toast.success("تم تأكيد الأمر باعتماد مالي"); router.refresh(); }
          else toast.error(r2.error ?? t("تعذّر التنفيذ"));
        });
      });
    })();

  let primary: ReactNode;
  const items: DocAction[] = [];

  if (canManage) {
    if (status === "CLOSED") {
      items.push({ label: "إعادة فتح الأمر", icon: "LockOpen", disabled: busy,
        onSelect: () => run(() => isSales ? reopenSalesOrderAction(orderId) : reopenPurchaseOrderAction(orderId), "تم إعادة فتح الأمر") });
    } else if (status === "CANCELLED") {
      // Can be deleted if it isn't linked to any receipt/delivery.
      items.push({ label: "حذف", icon: "Trash2", danger: true, disabled: busy,
        onSelect: () => run(() => isSales ? deleteSalesOrderAction(orderId) : deletePurchaseOrderAction(orderId), "تم حذف الأمر", isSales ? "/sales/orders" : "/purchases/orders", isSales ? t("أمر البيع") : t("أمر الشراء")) });
    } else if (status === "DRAFT") {
      // No stock/GL yet. A purchase order above the approval threshold must be approved first.
      const needApprove = type === "purchase" && poNeedsApproval && !poApproved;
      primary = needApprove ? (
        <Button size="sm" disabled={busy} onClick={() => run(() => approvePurchaseOrderAction(orderId), "تم اعتماد الأمر")}>
          <Icon name="ShieldCheck" className="size-4" />{t("اعتماد")}
        </Button>
      ) : (
        <Button size="sm" disabled={busy}
          onClick={() => (isSales ? confirmSales() : run(() => confirmPurchaseOrderAction(orderId), "تم تأكيد الأمر"))}>
          <Icon name="Check" className="size-4" />{t("تأكيد")}
        </Button>
      );
      items.push({ label: "تعديل", icon: "Pencil", href: `/${isSales ? "sales" : "purchases"}/orders/${orderId}/edit` });
      items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: busy,
        onSelect: () => run(() => isSales ? deleteSalesOrderAction(orderId) : deletePurchaseOrderAction(orderId), "تم حذف المسودة") });
    } else if (status === "PARTIALLY_DELIVERED" || status === "PARTIALLY_RECEIVED") {
      primary = (
        <Button size="sm" disabled={busy} onClick={() => router.push(fulfillPath)}>
          <Icon name={isSales ? "Truck" : "PackageCheck"} className="size-4" />{isSales ? t("متابعة التسليم") : t("متابعة الاستلام")}
        </Button>
      );
      items.push({ label: "إغلاق الأمر", icon: "Lock", disabled: busy, onSelect: closeOrder });
    } else if (status === "CONFIRMED") {
      primary = (
        <Button size="sm" disabled={busy} onClick={() => router.push(fulfillPath)}>
          <Icon name={isSales ? "Truck" : "PackageCheck"} className="size-4" />{isSales ? t("إنشاء إذن صرف") : t("إنشاء إذن استلام")}
        </Button>
      );
      if (isSales) {
        items.push({ label: "الدورة الكاملة (صرف + فاتورة)", icon: "Zap", disabled: busy,
          onSelect: () => run(() => fulfillOrderAction(orderId), "تم تنفيذ الدورة: إذن صرف + فاتورة مُرحّلة") });
        // Purchases have ONE cycle (أمر ← إذن استلام ← فاتورة) — the direct-to-invoice
        // shortcut is sales-only, where no goods-receipt step exists.
        items.push({ label: "إنشاء فاتورة بيع", icon: "FileText", disabled: busy,
          onSelect: () => run(() => convertSalesOrderToInvoiceAction(orderId), "تم التحويل إلى فاتورة (مسودة)", invoiceDest) });
      }
      items.push({ label: "إعادة فتح كمسودة", icon: "Undo2", disabled: busy,
        onSelect: () => run(() => isSales ? revertSalesOrderToDraftAction(orderId) : revertPurchaseOrderToDraftAction(orderId), "تم إعادة فتح الأمر كمسودة") });
      items.push({ label: "إغلاق الأمر", icon: "Lock", disabled: busy, onSelect: closeOrder });
      items.push({ label: "إلغاء الأمر", icon: "X", danger: true, disabled: busy,
        onSelect: () => run(() => isSales ? cancelSalesOrderAction(orderId) : cancelPurchaseOrderAction(orderId), "تم إلغاء الأمر") });
    }
  }

  if (canChain && CHAIN_STATUSES.has(status)) {
    items.push({ label: "إلغاء السلسلة كلها", icon: "Undo2", danger: true, disabled: busy, onSelect: chain.run });
  }

  return <DocumentActions primary={primary} printHref={printHref} items={items} />;
}
