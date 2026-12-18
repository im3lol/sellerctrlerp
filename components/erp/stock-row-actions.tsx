"use client";

import { useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { confirmStockTransferAction, deleteStockTransferAction, cancelStockTransferAction } from "@/app/actions/erp/stock-transfers";
import { confirmStockAdjustmentAction, deleteStockAdjustmentAction, cancelStockAdjustmentAction } from "@/app/actions/erp/stock-adjustments";
import { confirm } from "@/components/erp/confirm";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { type BulkRow } from "@/components/erp/barcode-print";

export function StockRowActions({
  docId,
  docNumber,
  type,
  status,
  canManage,
  canCancel = false,
  dest,
  printHref,
  barcode,
}: {
  docId: string;
  /** The document number — its URL. Actions still take the id. */
  docNumber: string;
  type: "transfer" | "adjustment";
  status: string;
  canManage: boolean;
  /** inventory.confirm — may cancel a posted document (reverses its stock movements). */
  canCancel?: boolean;
  dest?: string; // navigate here after a successful action (e.g. from a detail page)
  /** Detail page: render the header «إجراءات» menu (print first) instead of row buttons. */
  printHref?: string;
  /** Detail page: label-printing rows for the menu's «طباعة باركود». */
  barcode?: { docTitle: string; rows: BulkRow[] };
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const isTransfer = type === "transfer";

  const run = (opts: Parameters<typeof confirm>[0], fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    start(async () => {
      if (!(await confirm(opts))) return;
      const r = await fn();
      if (r.ok) { toast.success(ok); if (dest) router.push(dest); router.refresh(); }
      else toast.error(r.error ?? t("تعذّر التنفيذ"));
    });

  const cancelDoc = () => run(
    {
      title: isTransfer ? t("إلغاء التحويل") : t("إلغاء التسوية"),
      description: isTransfer
        ? t("هترجع البضاعة من المخزن الوجهة للمخزن المصدر. لو البضاعة اتصرفت من المخزن الوجهة، الإلغاء هيترفض.")
        : t("هتتعكس حركات المخزون والقيد المحاسبي للتسوية. لو الكمية الزيادة اتصرفت، الإلغاء هيترفض."),
      confirmText: t("إلغاء المستند"), danger: true,
    },
    () => isTransfer ? cancelStockTransferAction(docId) : cancelStockAdjustmentAction(docId),
    isTransfer ? "تم إلغاء التحويل وإرجاع البضاعة" : "تم إلغاء التسوية وعكس أثرها");
  const docLabel = isTransfer ? t("التحويل") : t("التسوية");
  const confirmDoc = () => run(
    { title: t("تأكيد وترحيل"), description: fill(t("سيتم ترحيل {0} محاسبياً وتحديث المخزون."), [docLabel]), confirmText: t("تأكيد وترحيل") },
    () => isTransfer ? confirmStockTransferAction(docId) : confirmStockAdjustmentAction(docId), "تم التأكيد والترحيل");
  const deleteDoc = () => run(
    { title: t("حذف المسودة"), description: fill(t("سيتم حذف مسودة {0} نهائياً."), [docLabel]), confirmText: t("حذف"), danger: true },
    () => isTransfer ? deleteStockTransferAction(docId) : deleteStockAdjustmentAction(docId), "تم حذف المسودة");

  if (printHref) {
    const items: DocAction[] = [];
    const draft = status === "DRAFT" && canManage;
    if (draft && isTransfer) items.push({ label: "تعديل", icon: "Pencil", href: `/inventory/transfers/${encodeURIComponent(docNumber)}/edit` });
    if (draft) items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending, onSelect: deleteDoc });
    if (status === "POSTED" && canCancel) items.push({ label: isTransfer ? "إلغاء التحويل" : "إلغاء التسوية", icon: "Ban", danger: true, disabled: pending, onSelect: cancelDoc });
    return (
      <DocumentActions printHref={printHref} items={items} barcode={barcode}
        primary={draft ? <Button size="sm" disabled={pending} onClick={confirmDoc}><Icon name="Check" className="size-4" />{t("تأكيد")}</Button> : undefined} />
    );
  }

  if (status === "POSTED" && canCancel) {
    return (
      <Button size="sm" variant="outline" disabled={pending} className="text-destructive" onClick={cancelDoc}>
        <Icon name="Ban" className="size-4" />{t("إلغاء")}
      </Button>
    );
  }
  if (!canManage || status !== "DRAFT") return null;

  return (
    <div className="flex gap-1">
      <Button size="sm" disabled={pending} onClick={confirmDoc}>
        <Icon name="Check" className="size-4" />{t("تأكيد")}
      </Button>
      {isTransfer && (
        <Button asChild size="sm" variant="outline">
          <Link href={`/inventory/transfers/${encodeURIComponent(docNumber)}/edit`}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link>
        </Button>
      )}
      <Button size="sm" variant="ghost" disabled={pending} aria-label={t("حذف")} onClick={deleteDoc}>
        <Icon name="Trash2" className="size-4 text-destructive" />
      </Button>
    </div>
  );
}
