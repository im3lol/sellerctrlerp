"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { approveLeaveRequestAction, rejectLeaveRequestAction, deleteLeaveRequestAction, cancelLeaveRequestAction } from "@/app/actions/erp/leave-requests";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";

export function LeaveRequestRowActions({ id, status, canManage }: { id: string; status: string; canManage: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    start(async () => { const r = await fn(); if (r.ok) { toast.success(ok); router.refresh(); } else toast.error(r.error ?? t("تعذّر التنفيذ")); });

  if (canManage && status === "APPROVED") {
    return <Button size="sm" variant="ghost" className="text-destructive" disabled={pending} onClick={() => run(() => cancelLeaveRequestAction(id), "تم إلغاء الإجازة")}><Icon name="Ban" className="size-4" />{t("إلغاء")}</Button>;
  }
  if (!canManage || status !== "DRAFT") return null;

  return (
    <div className="flex gap-1">
      <Button size="sm" disabled={pending} onClick={() => run(() => approveLeaveRequestAction(id), "تم اعتماد الإجازة")}><Icon name="Check" className="size-4" />{t("اعتماد")}</Button>
      <Button size="sm" variant="outline" disabled={pending} onClick={() => run(() => rejectLeaveRequestAction(id), "تم رفض الطلب")}><Icon name="X" className="size-4" />{t("رفض")}</Button>
      <Button size="icon" variant="ghost" disabled={pending} aria-label={t("حذف")} onClick={() => run(() => deleteLeaveRequestAction(id), "تم الحذف")}><Icon name="Trash2" className="size-4 text-destructive" /></Button>
    </div>
  );
}
