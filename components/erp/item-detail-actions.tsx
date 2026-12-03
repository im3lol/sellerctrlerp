"use client";

import Link from "next/link";
import { itemHref } from "@/lib/erp/item-href";
import { useT } from "@/lib/i18n/client";
import { fill } from "@/lib/i18n";
import { confirm } from "@/components/erp/confirm";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { deleteItemAction } from "@/app/actions/erp/items";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";

export function ItemDetailActions({ itemId, itemCode, canEdit, canDelete }: { itemId: string; itemCode: string; canEdit: boolean; canDelete: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  if (!canEdit && !canDelete) return null;

  const del = async () => {
    const go = await confirm({ danger: true, title: fill(t("حذف الصنف {0}؟"), [itemCode]), description: t("الحذف نهائي ولا يمكن التراجع عنه."), confirmText: t("احذف") });
    if (!go) return;
    start(async () => {
      const r = await deleteItemAction(itemId);
      if (r.ok) { toast.success("تم حذف الصنف"); router.push("/inventory/items"); router.refresh(); }
      else toast.error(r.error ?? t("تعذّر الحذف"));
    });
  };

  return (
    <div className="flex gap-2">
      {canEdit && <Button asChild variant="outline" size="sm"><Link href={itemHref(itemCode, "/edit")}><Icon name="Pencil" className="size-4" />{t("تعديل")}</Link></Button>}
      {canDelete && <Button variant="ghost" size="sm" disabled={pending} onClick={del}><Icon name="Trash2" className="size-4 text-destructive" />{t("حذف")}</Button>}
    </div>
  );
}
