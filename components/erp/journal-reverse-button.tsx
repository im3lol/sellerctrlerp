"use client";

import { useTransition } from "react";
import { useRouter } from "next/navigation";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import { reverseEntryAction } from "@/app/actions/erp/journal";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";

/** Row-level "عكس" for a posted manual/recurring entry (document entries are undone from their document). */
export function JournalReverseButton({ id }: { id: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Button size="sm" variant="ghost" className="text-destructive" disabled={pending}
      onClick={() => void (async () => {
        if (!(await confirm({ danger: true, title: t("عكس القيد"), description: t("هيتعمل قيد عكسي بنفس الحسابات والمبالغ، والقيد الأصلي يفضل موجود."), confirmText: t("عكس") }))) return;
        start(async () => {
          const r = await reverseEntryAction(id);
          if (r.ok) { toast.success("تم عكس القيد"); router.refresh(); }
          else toast.error(r.error ?? t("تعذّر التنفيذ"));
        });
      })()}>
      <Icon name="Undo2" className="size-4" />{t("عكس")}
    </Button>
  );
}
