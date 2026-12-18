"use client";

import { useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { postDraftEntryAction, reverseEntryAction, deleteDraftEntryAction } from "@/app/actions/erp/journal";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";

export function JournalEntryActions({
  entryId,
  status,
  isReversal,
  canPost,
  canReverse,
  canDelete,
  editHref,
  printHref,
}: {
  entryId: string;
  status: string;
  isReversal: boolean;
  canPost: boolean;
  canReverse: boolean;
  canDelete: boolean;
  editHref?: string; // set by the detail page only for an editable (DRAFT, manual) entry
  printHref?: string;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();

  const run = (fn: () => Promise<{ ok?: boolean; error?: string }>, success: string, after?: string) =>
    start(async () => {
      const r = await fn();
      if (r.ok) {
        toast.success(success);
        if (after) router.push(after);
        router.refresh();
      } else {
        toast.error(r.error ?? t("تعذّر تنفيذ الإجراء"));
      }
    });

  const items: DocAction[] = [];
  if (status === "DRAFT" && canDelete && editHref) items.push({ label: "تعديل", icon: "Pencil", href: editHref });
  if (status === "DRAFT" && canDelete) {
    items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending,
      onSelect: () => void (async () => {
        if (!(await confirm({ danger: true, description: t("حذف المسودة؟") }))) return;
        run(() => deleteDraftEntryAction(entryId), "تم حذف المسودة", "/accounting/journal");
      })() });
  }
  if (status === "POSTED" && !isReversal && canReverse) {
    items.push({ label: "عكس القيد", icon: "Undo2", danger: true, disabled: pending,
      onSelect: () => void (async () => {
        if (!(await confirm({ danger: true, title: t("عكس القيد"), description: t("هيتعمل قيد عكسي بنفس المبالغ، والقيد الأصلي يفضل في الدفاتر متعلّم إنه معكوس."), confirmText: t("تأكيد العكس") }))) return;
        run(() => reverseEntryAction(entryId), "تم عكس القيد");
      })() });
  }

  return (
    <DocumentActions
      printHref={printHref}
      primary={status === "DRAFT" && canPost ? (
        <Button size="sm" disabled={pending} onClick={() => run(() => postDraftEntryAction(entryId), "تم ترحيل القيد")}>
          <Icon name="Check" className="size-4" />{t("ترحيل")}
        </Button>
      ) : undefined}
      items={items}
    />
  );
}
