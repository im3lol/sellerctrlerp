"use client";

import { useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { confirmDeliveryAction, deleteDeliveryAction, cancelDeliveryAction, convertDeliveryToInvoiceAction } from "@/app/actions/erp/deliveries";
import { deleteCancelledDocumentAction } from "@/app/actions/erp/doc-purge";
import { confirmPurge } from "@/components/erp/purge-confirm";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm, doneAsQuestion } from "@/components/erp/confirm";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { type BulkRow } from "@/components/erp/barcode-print";

/** إذن صرف header: the workflow's next step stays a button, everything else folds into
 *  the shared «إجراءات» menu (components/erp/document-actions.tsx). */
export function DeliveryDetailActions({
  id, number, status, canManage, printHref, barcodeRows = [],
}: {
  id: string; number: string; status: string; canManage: boolean;
  printHref: string; barcodeRows?: BulkRow[];
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string) => {
    void (async () => {
      if (!(await confirm({ danger: /حذف|إلغاء|عكس|مرتجع/.test(ok), description: doneAsQuestion(ok) }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const bill = () =>
    void (async () => {
      if (!(await confirm({ title: "تحويل لفاتورة", description: "إنشاء مسودة فاتورة بيع من هذا الإذن؟" }))) return;
      start(async () => {
        const r = await convertDeliveryToInvoiceAction(id);
        if (r.ok) { toast.success("تم إنشاء مسودة فاتورة — راجِعها وأكّدها"); router.push(r.invoiceId ? `/sales/invoices/${r.invoiceId}` : "/sales/invoices"); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التحويل"));
      });
    })();

  const items: DocAction[] = [{ label: "طباعة", icon: "Printer", href: printHref, newTab: true }];
  if (canManage) {
    if (status === "DRAFT") {
      items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending,
        onSelect: () => run(() => deleteDeliveryAction(id), "تم حذف المسودة", "/sales/deliveries") });
    } else if (status === "DELIVERED" || status === "INVOICED") {
      if (status === "DELIVERED") items.push({ label: "تحويل لفاتورة", icon: "FileText", disabled: pending, onSelect: bill });
      items.push({ label: "مرتجع (إرجاع للمخزن)", icon: "Undo2", danger: true, disabled: pending,
        onSelect: () => router.push(`/sales/deliveries/${encodeURIComponent(number)}/return`) });
      // Data-entry undo — refuses (naming them) once the goods are invoiced or returned.
      if (status === "DELIVERED") items.push({ label: "إلغاء إذن الصرف", icon: "Ban", danger: true, disabled: pending,
        onSelect: () => run(() => cancelDeliveryAction(id), "تم إلغاء إذن الصرف وعكس أثره") });
    } else if (status === "CANCELLED") {
      items.push({ label: "حذف نهائي", icon: "Trash2", danger: true, disabled: pending,
        onSelect: () => void (async () => {
          if (!(await confirmPurge("إذن الصرف"))) return;
          start(async () => {
            const r = await deleteCancelledDocumentAction("delivery", id);
            if (r.ok) { toast.success("تم حذف الإذن نهائياً"); router.push("/sales/deliveries"); router.refresh(); }
            else toast.error(r.error ?? t("تعذّر الحذف"));
          });
        })() });
    }
  }

  return (
    <DocumentActions
      primary={canManage && status === "DRAFT" ? (
        <Button size="sm" disabled={pending} onClick={() => run(() => confirmDeliveryAction(id), "تم تأكيد إذن الصرف وترحيله")}>
          <Icon name="Check" className="size-4" />{t("تأكيد الصرف")}
        </Button>
      ) : undefined}
      items={items}
      barcode={barcodeRows.length ? { docTitle: fill(t("إذن صرف {0}"), [number]), rows: barcodeRows } : undefined}
    />
  );
}
