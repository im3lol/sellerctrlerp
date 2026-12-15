"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import {
  confirmPurchaseOrderAction, cancelPurchaseOrderAction, deletePurchaseOrderAction, revertPurchaseOrderToDraftAction, closePurchaseOrderAction, reopenPurchaseOrderAction, approvePurchaseOrderAction,
} from "@/app/actions/erp/purchase-orders";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { confirm } from "@/components/erp/confirm";
import { confirmPurge } from "@/components/erp/purge-confirm";

/** Per-row "⋮" quick actions for the purchase orders list — same status-driven
 *  actions as OrderRowActions (the detail-page header version), just compacted
 *  into menu items so a single action doesn't require opening the order first. */
export function PurchaseOrderRowMenu({
  orderId, number, status, canManage, poNeedsApproval, poApproved,
}: {
  orderId: string; number: string; status: string; canManage: boolean;
  poNeedsApproval?: boolean; poApproved?: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string, purgeLabel?: string) => {
    void (async () => {
      if (!(await (purgeLabel ? confirmPurge(purgeLabel) : confirm({ danger: /حذف|إلغاء/.test(ok) })))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(t(ok)); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const closeOrder = () =>
    void (async () => {
      if (!(await confirm({ title: t("إغلاق الأمر"), description: t("إغلاق الأمر يوقف استلام الكمية المتبقية، وما تم استلامه يبقى كما هو ويمكن فوترته. تقدر تعيد فتح الأمر بعدين."), confirmText: t("أغلق الأمر") }))) return;
      start(async () => {
        const r = await closePurchaseOrderAction(orderId);
        if (r.ok) { toast.success(t("تم إغلاق الأمر")); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();

  const encoded = encodeURIComponent(number);
  const needApprove = !!poNeedsApproval && !poApproved;

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" disabled={pending} aria-label={t("إجراءات")}>
          <Icon name="MoreVertical" className="size-4" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuItem asChild><Link href={`/purchases/orders/${encoded}`}><Icon name="Eye" className="size-4" />{t("فتح")}</Link></DropdownMenuItem>
        <DropdownMenuItem asChild><Link href={`/purchases/orders/${encoded}/print`} target="_blank" rel="noopener"><Icon name="Printer" className="size-4" />{t("طباعة")}</Link></DropdownMenuItem>
        <DropdownMenuItem asChild><a href={`/api/erp/purchases/orders/export?numbers=${encoded}`}><Icon name="FileSpreadsheet" className="size-4" />{t("تنزيل Excel")}</a></DropdownMenuItem>

        {canManage && status === "DRAFT" && (
          <>
            <DropdownMenuSeparator />
            {needApprove ? (
              <DropdownMenuItem onClick={() => run(() => approvePurchaseOrderAction(orderId), "تم اعتماد الأمر")}>
                <Icon name="ShieldCheck" className="size-4" />{t("اعتماد")}
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem onClick={() => run(() => confirmPurchaseOrderAction(orderId), "تم تأكيد الأمر")}>
                <Icon name="Check" className="size-4" />{t("تأكيد")}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem asChild><Link href={`/purchases/orders/${orderId}/edit`}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link></DropdownMenuItem>
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => run(() => deletePurchaseOrderAction(orderId), "تم حذف المسودة")}>
              <Icon name="X" className="size-4" />{t("إلغاء")}
            </DropdownMenuItem>
          </>
        )}

        {canManage && status === "CANCELLED" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => run(() => deletePurchaseOrderAction(orderId), "تم حذف الأمر", "/purchases/orders", "أمر الشراء")}>
              <Icon name="Trash2" className="size-4" />{t("حذف")}
            </DropdownMenuItem>
          </>
        )}

        {canManage && status === "PARTIALLY_RECEIVED" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild><Link href={`/purchases/orders/${orderId}/receive`}><Icon name="PackageCheck" className="size-4" />{t("متابعة الاستلام")}</Link></DropdownMenuItem>
            <DropdownMenuItem onClick={closeOrder}><Icon name="Lock" className="size-4" />{t("إغلاق الأمر")}</DropdownMenuItem>
          </>
        )}

        {canManage && status === "CONFIRMED" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem asChild><Link href={`/purchases/orders/${orderId}/receive`}><Icon name="PackageCheck" className="size-4" />{t("إنشاء إذن استلام")}</Link></DropdownMenuItem>
            <DropdownMenuItem onClick={() => run(() => revertPurchaseOrderToDraftAction(orderId), "تم إعادة فتح الأمر كمسودة")}>
              <Icon name="Undo2" className="size-4" />{t("إعادة فتح كمسودة")}
            </DropdownMenuItem>
            <DropdownMenuItem onClick={closeOrder}><Icon name="Lock" className="size-4" />{t("إغلاق الأمر")}</DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem className="text-destructive focus:text-destructive" onClick={() => run(() => cancelPurchaseOrderAction(orderId), "تم إلغاء الأمر")}>
              <Icon name="X" className="size-4" />{t("إلغاء الأمر")}
            </DropdownMenuItem>
          </>
        )}

        {canManage && status === "CLOSED" && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => run(() => reopenPurchaseOrderAction(orderId), "تم إعادة فتح الأمر")}>
              <Icon name="LockOpen" className="size-4" />{t("إعادة فتح الأمر")}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
