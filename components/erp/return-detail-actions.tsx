"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { confirmSalesReturnAction, deleteSalesReturnAction, reverseSalesReturnAction } from "@/app/actions/erp/sales-returns";
import { confirmPurchaseReturnAction, deletePurchaseReturnAction, reversePurchaseReturnAction } from "@/app/actions/erp/purchase-returns";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { deleteCancelledDocumentAction } from "@/app/actions/erp/doc-purge";
import { confirmPurge } from "@/components/erp/purge-confirm";

/** Manage a return from its detail page: delete a draft, or cancel (reverse) a posted one. */
export function ReturnDetailActions({ id, type, status, canManage, dest: destProp, printHref }: { id: string; type: "sales" | "purchase"; status: string; canManage: boolean; dest?: string; printHref?: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const dest = destProp ?? (type === "sales" ? "/sales/invoices" : "/purchases/invoices");
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) => {
    void (async () => {
      if (!(await confirm({ danger: /حذف|إلغاء|عكس/.test(ok) }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const items: DocAction[] = [];
  if (!canManage) { /* viewers get print only */ } else if (status === "DRAFT") {
    items.push({ label: "حذف المرتجع", icon: "Trash2", danger: true, disabled: pending,
      onSelect: () => run(() => type === "sales" ? deleteSalesReturnAction(id) : deletePurchaseReturnAction(id), "تم حذف المرتجع") });
  } else if (status === "POSTED") {
    items.push({ label: "إلغاء المرتجع", icon: "X", danger: true, disabled: pending,
      onSelect: () => run(() => type === "sales" ? reverseSalesReturnAction(id) : reversePurchaseReturnAction(id), "تم إلغاء المرتجع وعكسه") });
  } else if (status === "CANCELLED") {
    items.push({ label: "حذف نهائي", icon: "Trash2", danger: true, disabled: pending,
      onSelect: () => void (async () => {
        const label = type === "sales" ? t("مرتجع البيع") : t("مرتجع الشراء");
        if (!(await confirmPurge(label))) return;
        start(async () => {
          const r = await deleteCancelledDocumentAction(type === "sales" ? "salesReturn" : "purchaseReturn", id);
          if (r.ok) { toast.success("تم حذف المرتجع نهائياً"); router.push(dest); router.refresh(); }
          else toast.error(r.error ?? t("تعذّر الحذف"));
        });
      })() });
  }

  return (
    <DocumentActions
      printHref={printHref}
      primary={canManage && status === "DRAFT" ? (
        <Button size="sm" disabled={pending} onClick={() => run(() => type === "sales" ? confirmSalesReturnAction(id) : confirmPurchaseReturnAction(id), "تم تأكيد المرتجع وترحيله")}>
          <Icon name="Check" className="size-4" />{t("تأكيد المرتجع")}
        </Button>
      ) : undefined}
      items={items}
    />
  );
}
