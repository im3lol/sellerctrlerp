"use client";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import { useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { approveMaterialRequestAction, deleteMaterialRequestAction, cancelMaterialRequestAction } from "@/app/actions/erp/material-requests";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";

export function RequisitionRowActions({ id, number, status, canManage, canCancel = false, printHref }: { id: string; number: string; status: string; canManage: boolean; canCancel?: boolean; /** Set on the detail page: render the header «إجراءات» menu instead of row buttons. */ printHref?: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    start(async () => { const r = await fn(); if (r.ok) { toast.success(ok); router.refresh(); } else toast.error(r.error ?? t("تعذّر التنفيذ")); });
  const cancelReq = () => void (async () => {
    if (!(await confirm({ danger: true, title: t("إلغاء الطلب"), description: t("الطلب هيتقفل بحالة «ملغي» ومش هيتحوّل لأمر شراء."), confirmText: t("إلغاء المستند") }))) return;
    run(() => cancelMaterialRequestAction(id), "تم إلغاء الطلب");
  })();

  if (printHref) {
    const items: DocAction[] = [];
    let primary: ReactNode;
    if (status === "DRAFT" && canManage) {
      primary = <Button size="sm" disabled={pending} onClick={() => run(() => approveMaterialRequestAction(id), "تم اعتماد الطلب")}><Icon name="Check" className="size-4" />{t("اعتماد")}</Button>;
      items.push({ label: "تعديل", icon: "Pencil", href: `/purchases/requisitions/${encodeURIComponent(number)}/edit` });
      items.push({ label: "حذف", icon: "Trash2", danger: true, disabled: pending, onSelect: () => void (async () => {
        if (!(await confirm({ danger: true, description: t("حذف الطلب؟") }))) return;
        run(() => deleteMaterialRequestAction(id), "تم الحذف");
      })() });
    }
    if (status === "APPROVED" && canManage) {
      primary = <Button size="sm" asChild><Link href={`/purchases/orders/new?fromRequisition=${id}`}><Icon name="ClipboardList" className="size-4" />{t("تحويل لأمر شراء")}</Link></Button>;
    }
    if (status === "APPROVED" && canCancel) items.push({ label: "إلغاء الطلب", icon: "Ban", danger: true, disabled: pending, onSelect: cancelReq });
    return <DocumentActions printHref={printHref} primary={primary} items={items} />;
  }
  if (!canManage && !canCancel) return null;

  return (
    <div className="flex gap-1">
      {status === "DRAFT" && (
        <>
          <Button size="sm" disabled={pending} onClick={() => run(() => approveMaterialRequestAction(id), "تم اعتماد الطلب")}><Icon name="Check" className="size-4" />{t("اعتماد")}</Button>
          <Button size="sm" variant="outline" asChild><Link href={`/purchases/requisitions/${encodeURIComponent(number)}/edit`}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link></Button>
          <Button size="icon" variant="ghost" disabled={pending} aria-label={t("حذف")} onClick={() => run(() => deleteMaterialRequestAction(id), "تم الحذف")}><Icon name="Trash2" className="size-4 text-destructive" /></Button>
        </>
      )}
      {status === "APPROVED" && canManage && (
        <Button size="sm" variant="outline" asChild>
          <Link href={`/purchases/orders/new?fromRequisition=${id}`}><Icon name="ClipboardList" className="size-4" />{t("تحويل لأمر شراء")}</Link>
        </Button>
      )}
      {status === "APPROVED" && canCancel && (
        <Button size="sm" variant="outline" className="text-destructive" disabled={pending}
        onClick={cancelReq}>
        <Icon name="Ban" className="size-4" />{t("إلغاء")}
      </Button>
      )}
    </div>
  );
}
