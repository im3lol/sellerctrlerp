"use client";

import { useRef, useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { addManualExpenseAction, deleteManualExpenseAction } from "@/app/actions/erp/manual-expenses";
import { confirm } from "@/components/erp/confirm";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { selectCls } from "@/lib/utils";

/** Add a manual expense to the platforms' P&L — one platform, or shared (split equally). */
export function ManualExpenseForm({ accounts }: { accounts: { code: string; name: string }[] }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const formRef = useRef<HTMLFormElement>(null);

  const submit = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    start(async () => {
      const r = await addManualExpenseAction({
        date: String(f.get("date") ?? ""),
        amount: String(f.get("amount") ?? ""),
        channel: String(f.get("channel") ?? "") || null,
        description: String(f.get("description") ?? ""),
      });
      if ("error" in r) toast.error(r.error);
      else {
        toast.success(t("اتسجل المصروف"));
        formRef.current?.reset();
        router.refresh();
      }
    });
  };

  return (
    <form ref={formRef} onSubmit={submit} className="grid gap-3 sm:grid-cols-[10rem_9rem_14rem_1fr_auto]">
      <Input type="date" name="date" aria-label={t("التاريخ")} defaultValue={new Date().toISOString().slice(0, 10)} required />
      <Input type="number" step="0.01" name="amount" aria-label={t("المبلغ")} placeholder={t("المبلغ")} required dir="ltr" />
      <select name="channel" aria-label={t("المنصة")} className={selectCls}>
        <option value="">{t("كل المنصات (يتقسم بالتساوي)")}</option>
        {accounts.map((a) => <option key={a.code} value={a.code}>{t(a.name)}</option>)}
      </select>
      <Input type="text" name="description" aria-label={t("الوصف")} placeholder={t("الوصف (إعلانات، مرتبات، تغليف…)")} />
      <Button type="submit" disabled={pending}>{t("إضافة")}</Button>
    </form>
  );
}

export function ManualExpenseDelete({ id }: { id: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const remove = () =>
    void (async () => {
      const go = await confirm({ danger: true, title: t("تمسح المصروف ده؟"), confirmText: "احذف", cancelText: "رجوع" });
      if (!go) return;
      start(async () => {
        const r = await deleteManualExpenseAction(id);
        if ("error" in r) toast.error(r.error);
        else router.refresh();
      });
    })();
  return <Button variant="ghost" size="sm" onClick={remove} disabled={pending}>{t("حذف")}</Button>;
}
