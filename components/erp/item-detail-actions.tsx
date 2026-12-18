"use client";

import { itemHref } from "@/lib/erp/item-href";
import { useT } from "@/lib/i18n/client";
import { fill } from "@/lib/i18n";
import { confirm } from "@/components/erp/confirm";
import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { deleteItemAction } from "@/app/actions/erp/items";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { type PrintCode } from "@/lib/erp/print-codes";

export function ItemDetailActions({ itemId, itemCode, itemName, codes, canEdit, canDelete }: { itemId: string; itemCode: string; itemName: string; codes: PrintCode[]; canEdit: boolean; canDelete: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const del = async () => {
    const go = await confirm({ danger: true, title: fill(t("حذف الصنف {0}؟"), [itemCode]), description: t("الحذف نهائي ولا يمكن التراجع عنه."), confirmText: t("احذف") });
    if (!go) return;
    start(async () => {
      const r = await deleteItemAction(itemId);
      if (r.ok) { toast.success("تم حذف الصنف"); router.push("/inventory/items"); router.refresh(); }
      else toast.error(r.error ?? t("تعذّر الحذف"));
    });
  };

  const items: DocAction[] = [];
  if (canEdit) items.push({ label: "تعديل", icon: "Pencil", href: itemHref(itemCode, "/edit") });
  if (canDelete) items.push({ label: "حذف الصنف", icon: "Trash2", danger: true, disabled: pending, onSelect: () => void del() });

  return (
    <DocumentActions items={items}
      barcode={codes.length ? { docTitle: itemName, rows: [{ itemName, qty: 1, codes }] } : undefined} />
  );
}
