"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { confirmExpenseAction, deleteExpenseAction, cancelExpenseAction } from "@/app/actions/erp/expenses";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";

export function ExpenseRowActions({ id, number, status, canManage, canCancel = false, afterDelete }: { id: string; number: string; status: string; canManage: boolean; canCancel?: boolean; afterDelete?: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string, go?: string) =>
    start(async () => {
      const r = await fn();
      if (r.ok) { toast.success(ok); if (go) router.push(go); else router.refresh(); }
      else toast.error(r.error ?? t("تعذّر التنفيذ"));
    });

  if (status === "POSTED" && canCancel) {
    return (
      <Button size="sm" variant="outline" className="text-destructive" disabled={pending}
        onClick={() => void (async () => {
          if (!(await confirm({ danger: true, title: t("إلغاء المصروف"), description: t("هيتعمل قيد عكسي للمصروف ويفضل المستند محفوظ بحالة «ملغي»."), confirmText: t("إلغاء المستند") }))) return;
          run(() => cancelExpenseAction(id), "تم إلغاء المصروف وعكس قيده");
        })()}>
        <Icon name="Ban" className="size-4" />{t("إلغاء")}
      </Button>
    );
  }
  if (!canManage || status !== "DRAFT") return null;

  return (
    <div className="flex gap-1">
      <Button size="sm" disabled={pending} onClick={() => run(() => confirmExpenseAction(id), "تم تأكيد المصروف وترحيله")}>
        <Icon name="Check" className="size-4" />{t("تأكيد")}
      </Button>
      <Button size="sm" variant="outline" asChild><Link href={`/accounting/expenses/${encodeURIComponent(number)}/edit`}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link></Button>
      <Button size="sm" variant="ghost" disabled={pending} aria-label={t("حذف")} onClick={() => run(() => deleteExpenseAction(id), "تم حذف المسودة", afterDelete)}>
        <Icon name="Trash2" className="size-4 text-destructive" />
      </Button>
    </div>
  );
}
