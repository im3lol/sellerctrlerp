"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { cancelInvestmentAction, cancelWithdrawalAction } from "@/app/actions/erp/investor-equity";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";

/** "إلغاء" on a capital contribution / withdrawal row — reverses its entry, keeps the row. */
export function InvestorTxnCancel({ id, kind }: { id: string; kind: "investment" | "withdrawal" }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button size="sm" variant="ghost" className="text-destructive" disabled={pending}
      onClick={() => void (async () => {
        if (!(await confirm({ danger: true, title: kind === "investment" ? t("إلغاء المساهمة") : t("إلغاء السحب"), description: t("هيتعمل قيد عكسي ويفضل السطر محفوظ بحالة «ملغي»."), confirmText: t("إلغاء المستند") }))) return;
        start(async () => {
          const r = kind === "investment" ? await cancelInvestmentAction(id) : await cancelWithdrawalAction(id);
          if (r.ok) { toast.success("تم الإلغاء وعكس القيد"); router.refresh(); }
          else toast.error(r.error ?? t("تعذّر التنفيذ"));
        });
      })()}>
      <Icon name="Ban" className="size-4" />{t("إلغاء")}
    </Button>
  );
}
