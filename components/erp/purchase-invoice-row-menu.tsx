"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { postPurchaseInvoiceAction, deletePurchaseInvoiceAction, cancelPurchaseInvoiceAction } from "@/app/actions/erp/purchase-invoices";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { confirm, doneAsQuestion } from "@/components/erp/confirm";

/** Per-row "⋮" quick actions for the purchase invoices list — same action set as
 *  PurchaseInvoiceDetailActions, compacted into a row menu. */
export function PurchaseInvoiceRowMenu({ id, number, status, canPost, canManage }: { id: string; number: string; status: string; canPost: boolean; canManage: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string) => {
    void (async () => {
      if (!(await confirm({ danger: /حذف|إلغاء/.test(ok), description: doneAsQuestion(ok) }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const encoded = encodeURIComponent(number);
  const items: DocAction[] = [
    { label: "فتح", icon: "Eye", href: `/purchases/invoices/${encoded}` },
    { label: "طباعة", icon: "Printer", href: `/purchases/invoices/${encoded}/print`, newTab: true },
    { label: "تنزيل Excel", icon: "FileSpreadsheet", href: `/api/erp/purchases/invoices/export?numbers=${encoded}` },
  ];

  if (status === "DRAFT") {
    if (canPost) items.push({ label: "تأكيد", icon: "Check", disabled: pending, onSelect: () => run(() => postPurchaseInvoiceAction(id), "تم تأكيد الفاتورة وترحيلها محاسبياً") });
    if (canManage) items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending, onSelect: () => run(() => deletePurchaseInvoiceAction(id), "تم حذف المسودة", "/purchases/invoices") });
  } else if (status !== "CANCELLED" && canManage) {
    items.push({ label: "مرتجع", icon: "Undo2", href: `/purchases/invoices/${encoded}/return` });
    if (canPost) items.push({ label: "إلغاء الفاتورة", icon: "Ban", danger: true, disabled: pending,
      onSelect: () => run(() => cancelPurchaseInvoiceAction(id), "تم إلغاء الفاتورة وعكس أثرها") });
  }

  return <DocumentActions items={items} compact />;
}
