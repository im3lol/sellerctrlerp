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

/** Row actions for a returns list: a draft is confirmed/deleted, a posted return cancelled (reversed). */
export function ReturnRowActions({
  returnId,
  type,
  status,
  canManage,
}: {
  returnId: string;
  type: "sales" | "purchase";
  status: string;
  canManage: boolean;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  if (!canManage || (status !== "DRAFT" && status !== "POSTED")) return null;
  const isSales = type === "sales";

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    start(async () => {
      const r = await fn();
      if (r.ok) { toast.success(ok); router.refresh(); }
      else toast.error(r.error ?? t("تعذّر التنفيذ"));
    });

  if (status === "POSTED") {
    return (
      <Button size="sm" variant="ghost" className="text-destructive" disabled={pending}
        onClick={() => void (async () => {
          if (!(await confirm({ danger: true, title: t("إلغاء المرتجع"), description: t("هيتعكس أثر المرتجع على المخزون والحسابات ويفضل محفوظ بحالة «ملغي»."), confirmText: t("إلغاء المستند") }))) return;
          run(() => isSales ? reverseSalesReturnAction(returnId) : reversePurchaseReturnAction(returnId), "تم إلغاء المرتجع وعكسه");
        })()}>
        <Icon name="Ban" className="size-4" />{t("إلغاء")}
      </Button>
    );
  }

  return (
    <div className="flex gap-1">
      <Button size="sm" disabled={pending}
        onClick={() => run(() => isSales ? confirmSalesReturnAction(returnId) : confirmPurchaseReturnAction(returnId), "تم تأكيد المرتجع وترحيله")}>
        <Icon name="Check" className="size-4" />{t("تأكيد")}
      </Button>
      <Button size="sm" variant="ghost" disabled={pending} aria-label={t("حذف")}
        onClick={() => run(() => isSales ? deleteSalesReturnAction(returnId) : deletePurchaseReturnAction(returnId), "تم حذف المسودة")}>
        <Icon name="Trash2" className="size-4 text-destructive" />
      </Button>
    </div>
  );
}
