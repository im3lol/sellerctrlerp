"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { confirmReceiptAction, deleteReceiptAction, convertReceiptToInvoiceAction, cancelReceiptAction } from "@/app/actions/erp/goods-receipts";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { confirm } from "@/components/erp/confirm";

/** Per-row "⋮" quick actions for the goods receipts (إذن استلام) list — same
 *  action set as ReceiptDetailActions, compacted into a row menu. */
export function ReceiptRowMenu({ id, number, status, canManage, canReceive }: { id: string; number: string; status: string; canManage: boolean; canReceive: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string) => {
    void (async () => {
      if (!(await confirm({ danger: /حذف|إلغاء|عكس|مرتجع/.test(ok) }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const bill = () =>
    void (async () => {
      if (!(await confirm({ title: "تحويل لفاتورة", description: "إنشاء مسودة فاتورة شراء من هذا الإذن؟" }))) return;
      start(async () => {
        const r = await convertReceiptToInvoiceAction(id);
        if (r.ok) { toast.success("تم إنشاء مسودة فاتورة — راجِعها وأكّدها"); router.push(r.invoiceId ? `/purchases/invoices/${r.invoiceId}` : "/purchases/invoices"); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التحويل"));
      });
    })();

  const encoded = encodeURIComponent(number);
  const items: DocAction[] = [
    { label: "فتح", icon: "Eye", href: `/purchases/receipts/${encoded}` },
    { label: "طباعة", icon: "Printer", href: `/purchases/receipts/${encoded}/print`, newTab: true },
    { label: "تنزيل Excel", icon: "FileSpreadsheet", href: `/api/erp/purchases/receipts/export?numbers=${encoded}` },
  ];

  if (status === "DRAFT" && canReceive) {
      items.push({ label: "تعديل المسودة", icon: "Pencil", href: `/purchases/receipts/${encoded}/edit` });
      items.push({ label: "تأكيد الاستلام", icon: "Check", disabled: pending, onSelect: () => run(() => confirmReceiptAction(id), "تم تأكيد الاستلام وترحيله") });
      items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending, onSelect: () => run(() => deleteReceiptAction(id), "تم حذف المسودة", "/purchases/receipts") });
  }
  if (canManage) {
    if (status === "RECEIVED" || status === "INVOICED") {
      if (status === "RECEIVED") items.push({ label: "تحويل لفاتورة", icon: "FileText", disabled: pending, onSelect: bill });
      items.push({ label: "تكاليف استيراد", icon: "Ship", onSelect: () => router.push(`/purchases/landed-costs/new?receipt=${encodeURIComponent(id)}`) });
      items.push({ label: "مرتجع (إرجاع للمخزن)", icon: "Undo2", danger: true, disabled: pending, onSelect: () => router.push(`/purchases/receipts/${encoded}/return`) });
      if (status === "RECEIVED") items.push({ label: "إلغاء الاستلام", icon: "Ban", danger: true, disabled: pending, onSelect: () => run(() => cancelReceiptAction(id), "تم إلغاء الاستلام وعكس أثره") });
    }
  }

  return <DocumentActions items={items} compact />;
}
