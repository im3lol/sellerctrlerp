"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import Link from "next/link";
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
import {
  DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator,
} from "@/components/ui/dropdown-menu";
import { confirm, doneAsQuestion } from "@/components/erp/confirm";
import { confirmPurge } from "@/components/erp/purge-confirm";

export function OrderRowActions({
  orderId,
  type,
  status,
  canManage,
  poNeedsApproval,
  poApproved,
}: {
  orderId: string;
  type: "sales" | "purchase";
  status: string;
  canManage: boolean;
  poNeedsApproval?: boolean;
  poApproved?: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  if (!canManage || status === "INVOICED") return null;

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
  const closeItem = (
    <DropdownMenuItem onClick={closeOrder}>
      <Icon name="Lock" className="size-4" />{t("إغلاق الأمر")}
    </DropdownMenuItem>
  );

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

  // CLOSED: stopped by hand; reopening brings back the status its lines say.
  if (status === "CLOSED") {
    return (
      <Button size="sm" variant="outline" disabled={pending}
        onClick={() => run(() => isSales ? reopenSalesOrderAction(orderId) : reopenPurchaseOrderAction(orderId), "تم إعادة فتح الأمر")}>
        <Icon name="LockOpen" className="size-4" />{t("إعادة فتح الأمر")}
      </Button>
    );
  }

  // CANCELLED: can be deleted if it isn't linked to any receipt/delivery.
  if (status === "CANCELLED") {
    return (
      <Button size="sm" variant="ghost" disabled={pending}
        onClick={() => run(() => isSales ? deleteSalesOrderAction(orderId) : deletePurchaseOrderAction(orderId), "تم حذف الأمر", isSales ? "/sales/orders" : "/purchases/orders", isSales ? t("أمر البيع") : t("أمر الشراء"))}>
        <Icon name="Trash2" className="size-4 text-destructive" />{t("حذف")}
      </Button>
    );
  }

  // DRAFT: confirm or cancel (delete the draft) — no stock/GL yet. A purchase
  // order above the approval threshold must be approved before it can be confirmed.
  if (status === "DRAFT") {
    const needApprove = type === "purchase" && poNeedsApproval && !poApproved;
    return (
      <div className="flex flex-wrap gap-1">
        {needApprove ? (
          <Button size="sm" disabled={pending}
            onClick={() => run(() => approvePurchaseOrderAction(orderId), "تم اعتماد الأمر")}>
            <Icon name="ShieldCheck" className="size-4" />{t("اعتماد")}
          </Button>
        ) : (
          <Button size="sm" disabled={pending}
            onClick={() => (isSales ? confirmSales() : run(() => confirmPurchaseOrderAction(orderId), "تم تأكيد الأمر"))}>
            <Icon name="Check" className="size-4" />{t("تأكيد")}
          </Button>
        )}
        {/* Drafts are freely editable (no stock/GL yet). */}
        <Button asChild size="sm" variant="outline" disabled={pending}>
          <Link href={`/${isSales ? "sales" : "purchases"}/orders/${orderId}/edit`}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link>
        </Button>
        <Button size="sm" variant="ghost" disabled={pending}
          onClick={() => run(() => isSales ? deleteSalesOrderAction(orderId) : deletePurchaseOrderAction(orderId), "تم حذف المسودة")}>
          <Icon name="X" className="size-4 text-destructive" />{t("إلغاء")}
        </Button>
      </div>
    );
  }

  // Partially executed: continue fulfilling (rest stays as backorder).
  if (status === "PARTIALLY_DELIVERED" || status === "PARTIALLY_RECEIVED") {
    return (
      <div className="flex flex-wrap gap-2">
        <Button size="sm" disabled={pending} onClick={() => router.push(fulfillPath)}>
          <Icon name={isSales ? "Truck" : "PackageCheck"} className="size-4" />{isSales ? t("متابعة التسليم") : t("متابعة الاستلام")}
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="outline" disabled={pending}>
              {t("إجراءات")}<Icon name="ChevronDown" className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-56">{closeItem}</DropdownMenuContent>
        </DropdownMenu>
      </div>
    );
  }

  // Fully delivered/received but not invoiced — bill from the delivery/receipt.
  if (status === "DELIVERED" || status === "RECEIVED") return null;

  // CONFIRMED: the next step (create the delivery/receipt) is a visible primary button;
  // the rest — shortcuts, reopen, cancel — sit in the actions menu.
  const fulfillLabel = isSales ? t("إنشاء إذن صرف") : t("إنشاء إذن استلام");
  const fulfillIcon = isSales ? "Truck" : "PackageCheck";
  return (
    <div className="flex flex-wrap gap-2">
      <Button size="sm" disabled={pending} onClick={() => router.push(fulfillPath)}>
        <Icon name={fulfillIcon} className="size-4" />{fulfillLabel}
      </Button>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="sm" variant="outline" disabled={pending}>
            {t("إجراءات")}<Icon name="ChevronDown" className="size-4" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-56">
          {isSales && (
            <>
              <DropdownMenuItem className="font-medium text-emerald-700 focus:text-emerald-700"
                onClick={() => run(() => fulfillOrderAction(orderId), "تم تنفيذ الدورة: إذن صرف + فاتورة مُرحّلة")}>
                <Icon name="Zap" className="size-4" />{t("الدورة الكاملة (صرف + فاتورة)")}
              </DropdownMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          {/* Purchases have ONE cycle (أمر ← إذن استلام ← فاتورة) — the direct-to-invoice
              shortcut is sales-only, where no goods-receipt step exists. */}
          {isSales && (
            <DropdownMenuItem
              onClick={() => run(() => convertSalesOrderToInvoiceAction(orderId), "تم التحويل إلى فاتورة (مسودة)", invoiceDest)}>
              <Icon name="FileText" className="size-4" />{t("إنشاء فاتورة بيع")}
            </DropdownMenuItem>
          )}
          <DropdownMenuItem
            onClick={() => run(() => isSales ? revertSalesOrderToDraftAction(orderId) : revertPurchaseOrderToDraftAction(orderId), "تم إعادة فتح الأمر كمسودة")}>
            <Icon name="Undo2" className="size-4" />{t("إعادة فتح كمسودة")}
          </DropdownMenuItem>
          {closeItem}
          <DropdownMenuSeparator />
          <DropdownMenuItem
            className="text-destructive focus:text-destructive"
            onClick={() => run(() => isSales ? cancelSalesOrderAction(orderId) : cancelPurchaseOrderAction(orderId), "تم إلغاء الأمر")}>
            <Icon name="X" className="size-4" />{t("إلغاء الأمر")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
