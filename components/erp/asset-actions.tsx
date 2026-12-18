"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { cancelAssetAction, undoAssetDisposalAction } from "@/app/actions/erp/fixed-assets";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";

/** Undo buttons on an asset: bring back a disposed asset, or cancel one registered by mistake. */
export function AssetActions({ id, status, hasDepreciation }: { id: string; status: string; hasDepreciation: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (title: string, description: string, fn: () => Promise<{ ok?: boolean; error?: string }>, ok: string) =>
    void (async () => {
      if (!(await confirm({ danger: true, title: t(title), description: t(description), confirmText: t("تأكيد") }))) return;
      start(async () => {
        const r = await fn();
        if (r.ok) { toast.success(ok); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();

  if (status === "DISPOSED") {
    return (
      <Button size="sm" variant="outline" disabled={pending}
        onClick={() => run("إلغاء الاستبعاد", "هيتعكس قيد الاستبعاد والأصل يرجع للدفاتر زي ما كان.", () => undoAssetDisposalAction(id), "تم إلغاء الاستبعاد")}>
        <Icon name="Undo2" className="size-4" />{t("إلغاء الاستبعاد")}
      </Button>
    );
  }
  if (status !== "CANCELLED" && !hasDepreciation) {
    return (
      <Button size="sm" variant="outline" className="text-destructive" disabled={pending}
        onClick={() => run("إلغاء الأصل", "هيتعكس قيد اقتناء الأصل (لو موجود) ويفضل الأصل محفوظ بحالة «ملغي».", () => cancelAssetAction(id), "تم إلغاء الأصل")}>
        <Icon name="Ban" className="size-4" />{t("إلغاء الأصل")}
      </Button>
    );
  }
  return null;
}
