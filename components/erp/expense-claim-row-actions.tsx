"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { approveExpenseClaimAction, deleteExpenseClaimAction, cancelExpenseClaimAction } from "@/app/actions/erp/expense-claims";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";

export function ExpenseClaimRowActions({ id, status, canManage }: { id: string; status: string; canManage: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    start(async () => { const r = await fn(); if (r.ok) { toast.success(ok); router.refresh(); } else toast.error(r.error ?? t("تعذّر التنفيذ")); });

  if (status === "APPROVED" && canManage) {
    return (
      <Button size="sm" variant="outline" className="text-destructive" disabled={pending}
        onClick={() => void (async () => {
          if (!(await confirm({ danger: true, title: t("إلغاء المطالبة"), description: t("هيتعمل قيد عكسي للمطالبة ويفضل المستند محفوظ بحالة «ملغي»."), confirmText: t("إلغاء المستند") }))) return;
          run(() => cancelExpenseClaimAction(id), "تم إلغاء المطالبة وعكس قيدها");
        })()}>
        <Icon name="Ban" className="size-4" />{t("إلغاء")}
      </Button>
    );
  }
  if (!canManage || status !== "DRAFT") return null;

  return (
    <div className="flex gap-1">
      <Button size="sm" disabled={pending} onClick={() => run(() => approveExpenseClaimAction(id), "تم اعتماد وترحيل المطالبة")}><Icon name="Check" className="size-4" />{t("اعتماد وترحيل")}</Button>
      <Button size="icon" variant="ghost" disabled={pending} aria-label={t("حذف")} onClick={() => run(() => deleteExpenseClaimAction(id), "تم الحذف")}><Icon name="Trash2" className="size-4 text-destructive" /></Button>
    </div>
  );
}
