"use client";
import { PageActions } from "@/components/erp/page-actions";

import { useState, useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/icon";
import { DocumentActions, type DocAction } from "@/components/erp/document-actions";
import { confirm } from "@/components/erp/confirm";
import { Label } from "@/components/ui/label";
import { Input } from "@/components/ui/input";
import { createDistributionAction, confirmDistributionAction, deleteDistributionAction, cancelDistributionAction } from "@/app/actions/erp/investor-equity";

/** Draft a distribution. Shares are allocated server-side from each investor's net capital. */
export function DistributionForm({ suggestedProfit }: { suggestedProfit: number }) {
  const t = useT();
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pending, start] = useTransition();
  const year = new Date().getUTCFullYear();

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    start(async () => {
      const res = await createDistributionAction({
        periodName: String(fd.get("periodName") ?? ""),
        periodStart: String(fd.get("periodStart") ?? ""),
        periodEnd: String(fd.get("periodEnd") ?? ""),
        distributionDate: String(fd.get("distributionDate") ?? ""),
        totalProfit: Number(fd.get("totalProfit") ?? 0),
      });
      if (res.ok) { toast.success("تم إنشاء التوزيع كمسودة"); router.refresh(); setOpen(false); }
      else toast.error(res.error ?? t("تعذّر الإنشاء"));
    });
  }

  if (!open) return <Button size="sm" onClick={() => setOpen(true)}>{t("توزيع أرباح جديد")}</Button>;

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">{t("توزيع أرباح جديد")}</CardTitle></CardHeader>
      <CardContent>
        <form onSubmit={submit} className="space-y-4">
      <PageActions>
            <Button type="submit" size="sm" disabled={pending}>{t("إنشاء مسودة")}</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>{t("إلغاء")}</Button>
          </PageActions>

          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="periodName">{t("اسم الفترة *")}</Label>
              <Input id="periodName" name="periodName" required defaultValue={fill(t("أرباح {0}"), [year])} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="totalProfit">{t("إجمالي الربح الموزَّع *")}</Label>
              <Input id="totalProfit" name="totalProfit" type="number" step="0.01" required defaultValue={suggestedProfit > 0 ? suggestedProfit : undefined} />
              {suggestedProfit > 0 && (
                <p className="text-xs text-muted-foreground">{t("صافي ربح السنة حتى الآن:")} {suggestedProfit.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2 })}</p>
              )}
            </div>
          </div>
          <div className="grid gap-3 sm:grid-cols-3">
            <div className="space-y-1">
              <Label htmlFor="periodStart">{t("بداية الفترة *")}</Label>
              <Input id="periodStart" name="periodStart" type="date" required defaultValue={`${year}-01-01`} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="periodEnd">{t("نهاية الفترة *")}</Label>
              <Input id="periodEnd" name="periodEnd" type="date" required defaultValue={`${year}-12-31`} />
            </div>
            <div className="space-y-1">
              <Label htmlFor="distributionDate">{t("تاريخ التوزيع *")}</Label>
              <Input id="distributionDate" name="distributionDate" type="date" required defaultValue={new Date().toISOString().slice(0, 10)} />
            </div>
          </div>
          <p className="text-xs text-muted-foreground">
            {t("تُحسب حصة كل مستثمر تلقائيًا من نسبة ملكيته (صافي رأس ماله)، بالقرش — ولا يُرحَّل أي قيد حتى تأكيد التوزيع.")}
          </p>

        </form>
      </CardContent>
    </Card>
  );
}

/** Confirm (post) or delete a DRAFT distribution. */
export function DistributionActions({ id, status, canManage, printHref }: { id: string; status: string; canManage: boolean; printHref?: string }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const items: DocAction[] = [];
  if (canManage && status === "POSTED") {
    items.push({ label: "إلغاء التوزيع", icon: "Ban", danger: true, disabled: pending, onSelect: () => void (async () => {
      if (!(await confirm({ danger: true, title: t("إلغاء التوزيع"), description: t("هيتعكس قيد توزيع الأرباح والمستحق للمستثمرين. لو اتصرف لحد من التوزيع ده، الإلغاء هيترفض."), confirmText: t("إلغاء المستند") }))) return;
      start(async () => {
        const res = await cancelDistributionAction(id);
        if (res.ok) { toast.success("تم إلغاء التوزيع وعكس قيده"); router.refresh(); }
        else toast.error(res.error ?? t("تعذّر التنفيذ"));
      });
    })() });
  }
  if (canManage && status === "DRAFT") {
    items.push({ label: "حذف المسودة", icon: "Trash2", danger: true, disabled: pending, onSelect: () => void (async () => {
      if (!(await confirm({ danger: true, description: t("حذف المسودة؟") }))) return;
      start(async () => {
        const res = await deleteDistributionAction(id);
        if (res.ok) { toast.success("تم حذف المسودة"); router.refresh(); }
        else toast.error(res.error ?? t("تعذّر الحذف"));
      });
    })() });
  }
  return (
    <DocumentActions
      printHref={printHref}
      primary={canManage && status === "DRAFT" ? (
        <Button size="sm" disabled={pending} onClick={() => start(async () => {
          const res = await confirmDistributionAction(id);
          if (res.ok) { toast.success("تم ترحيل التوزيع"); router.refresh(); }
          else toast.error(res.error ?? t("تعذّر الترحيل"));
        })}><Icon name="Check" className="size-4" />{t("تأكيد وترحيل")}</Button>
      ) : undefined}
      items={items}
    />
  );
}
