"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { cancelAssetAction, undoAssetDisposalAction } from "@/app/actions/erp/fixed-assets";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { confirm } from "@/components/erp/confirm";

/** An asset's «إجراءات» menu: print, and the undo actions — bring back a disposed asset, or cancel one registered by mistake. */
export function AssetActions({ id, status, hasDepreciation, canManage, printHref }: { id: string; status: string; hasDepreciation: boolean; canManage: boolean; printHref?: string }) {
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

  const items: DocAction[] = [];
  if (canManage && status === "DISPOSED") {
    items.push({ label: "إلغاء الاستبعاد", icon: "Undo2", disabled: pending,
      onSelect: () => run("إلغاء الاستبعاد", "هيتعكس قيد الاستبعاد والأصل يرجع للدفاتر زي ما كان.", () => undoAssetDisposalAction(id), "تم إلغاء الاستبعاد") });
  } else if (canManage && status !== "CANCELLED" && !hasDepreciation) {
    items.push({ label: "إلغاء الأصل", icon: "Ban", danger: true, disabled: pending,
      onSelect: () => run("إلغاء الأصل", "هيتعكس قيد اقتناء الأصل (لو موجود) ويفضل الأصل محفوظ بحالة «ملغي».", () => cancelAssetAction(id), "تم إلغاء الأصل") });
  }
  return <DocumentActions printHref={printHref} items={items} />;
}
