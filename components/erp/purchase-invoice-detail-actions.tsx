"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "@/lib/i18n/toast";
import { postPurchaseInvoiceAction, deletePurchaseInvoiceAction, cancelPurchaseInvoiceAction } from "@/app/actions/erp/purchase-invoices";
import { deleteCancelledDocumentAction } from "@/app/actions/erp/doc-purge";
import { confirmPurge } from "@/components/erp/purge-confirm";
import { Button } from "@/components/ui/button";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { Icon } from "@/components/icon";
import { confirm, doneAsQuestion } from "@/components/erp/confirm";

/** Draft purchase invoice: post / delete. Posted: a "مرتجع" shortcut. */
export function PurchaseInvoiceDetailActions({ id, number, status, canPost, canManage }: { id: string; number: string; status: string; canPost: boolean; canManage: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, dest?: string) => {
    void (async () => {
      if (!(await confirm({ danger: /حذف|إلغاء|عكس/.test(ok), description: doneAsQuestion(ok) }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(t(ok)); if (dest) router.push(dest); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  const printHref = `/purchases/invoices/${encodeURIComponent(number)}/print`;
  const items: DocAction[] = [{ label: "طباعة", icon: "Printer", href: printHref, newTab: true }];

  if (status === "DRAFT") {
    if (canManage) {
      items.push({ label: "تعديل المسودة", icon: "Edit", href: `/purchases/invoices/${encodeURIComponent(number)}/edit` });
      items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending,
        onSelect: () => run(() => deletePurchaseInvoiceAction(id), "تم حذف المسودة", "/purchases/invoices") });
    }
  } else if (status !== "CANCELLED" && canManage) {
    items.push({ label: "مرتجع", icon: "Undo2", href: `/purchases/invoices/${encodeURIComponent(number)}/return` });
    // Data-entry undo — refuses (naming them) once a credit note or payment exists.
    if (canPost) items.push({ label: "إلغاء الفاتورة", icon: "Ban", danger: true, disabled: pending,
      onSelect: () => run(() => cancelPurchaseInvoiceAction(id), "تم إلغاء الفاتورة وعكس أثرها") });
  } else if (status === "CANCELLED" && canPost) {
    items.push({ label: "حذف نهائي", icon: "Trash2", danger: true, disabled: pending,
      onSelect: () => void (async () => {
          if (!(await confirmPurge("فاتورة الشراء"))) return;
          start(async () => {
            const r = await deleteCancelledDocumentAction("invoice", id);
            if (r.ok) { toast.success("تم حذف الفاتورة نهائياً"); router.push("/purchases/invoices"); router.refresh(); }
            else toast.error(r.error ?? t("تعذّر الحذف"));
          });
        })() });
  }

  return (
    <DocumentActions
      primary={status === "DRAFT" && canPost ? (
        <Button size="sm" disabled={pending} onClick={() => run(() => postPurchaseInvoiceAction(id), "تم تأكيد الفاتورة وترحيلها محاسبياً")}>
          {pending ? <Loader2 className="size-4 animate-spin" /> : <Icon name="Check" className="size-4" />}{t("تأكيد")}
        </Button>
      ) : undefined}
      items={items}
    />
  );
}
