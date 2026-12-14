"use client";
import { PageActions } from "@/components/erp/page-actions";


import { useMemo, useState, useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { createManualEntryAction, updateManualEntryAction } from "@/app/actions/erp/journal";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Icon } from "@/components/icon";
import { CellCombobox } from "@/components/erp/cell-combobox";

type Option = { id: string; code: string; nameAr: string };
type Line = { accountId: string; description: string; debit: string; credit: string; costCenterId: string };

const emptyLine = (): Line => ({ accountId: "", description: "", debit: "", credit: "", costCenterId: "" });
const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export type JournalEntryInitial = { id: string; date: string; description: string; reference: string; lines: Line[] };

export function JournalEntryForm({
  accounts,
  costCenters,
  initial,
}: {
  accounts: Option[];
  costCenters: Option[];
  initial?: JournalEntryInitial;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const today = new Date().toISOString().slice(0, 10);
  const isEdit = !!initial?.id;

  const [date, setDate] = useState(initial?.date ?? today);
  const [description, setDescription] = useState(initial?.description ?? "");
  const [reference, setReference] = useState(initial?.reference ?? "");
  const [lines, setLines] = useState<Line[]>(initial?.lines?.length ? initial.lines : [emptyLine(), emptyLine()]);

  const accountOptions = useMemo(
    () => accounts.map((a) => ({ id: a.id, label: `${a.code} — ${t(a.nameAr)}` })),
    [accounts, t],
  );
  const accountLabel = useMemo(
    () => new Map(accountOptions.map((o) => [o.id, o.label])),
    [accountOptions],
  );
  const costCenterOptions = useMemo(
    () => costCenters.map((c) => ({ id: c.id, label: `${c.code} — ${t(c.nameAr)}` })),
    [costCenters, t],
  );
  const costCenterLabel = useMemo(
    () => new Map(costCenterOptions.map((o) => [o.id, o.label])),
    [costCenterOptions],
  );

  const totals = useMemo(() => {
    const debit = lines.reduce((s, l) => s + (Number(l.debit) || 0), 0);
    const credit = lines.reduce((s, l) => s + (Number(l.credit) || 0), 0);
    const diff = Math.round((debit - credit) * 100) / 100;
    return { debit, credit, diff, balanced: diff === 0 && debit > 0 };
  }, [lines]);

  const update = (i: number, patch: Partial<Line>) =>
    setLines((prev) => prev.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  const addLine = () => setLines((prev) => [...prev, emptyLine()]);
  const removeLine = (i: number) => setLines((prev) => (prev.length <= 2 ? prev : prev.filter((_, idx) => idx !== i)));

  const submit = (mode: "draft" | "post") =>
    start(async () => {
      if (!description.trim()) {
        toast.error("أدخل بيان القيد");
        return;
      }
      const payload = {
        date,
        description,
        reference,
        mode,
        lines: lines
          .filter((l) => l.accountId && (Number(l.debit) > 0 || Number(l.credit) > 0))
          .map((l) => ({
            accountId: l.accountId,
            debit: Number(l.debit) || 0,
            credit: Number(l.credit) || 0,
            description: l.description,
            costCenterId: l.costCenterId || undefined,
          })),
      };
      const r = isEdit
        ? await updateManualEntryAction(initial!.id, { date, description, reference, lines: payload.lines })
        : await createManualEntryAction(payload);
      if (r.ok) {
        toast.success(isEdit ? t("تم حفظ التعديلات") : mode === "post" ? t("تم ترحيل القيد") : t("تم حفظ المسودة"));
        router.push(isEdit ? `/accounting/journal/${initial!.id}` : "/accounting/journal");
        router.refresh();
      } else {
        toast.error(r.error ?? t("تعذّر الحفظ"));
      }
    });

  return (
    <div className="space-y-6">
      <PageActions>
              {isEdit ? (
                <Button type="button" disabled={pending || !totals.balanced} onClick={() => submit("draft")}>
                  <Icon name="Check" className="size-4" />{t("حفظ التعديلات")}
                </Button>
              ) : (
                <>
                  <Button type="button" variant="outline" disabled={pending} onClick={() => submit("draft")}>
                    {t("حفظ كمسودة")}
                  </Button>
                  <Button type="button" disabled={pending || !totals.balanced} onClick={() => submit("post")}>
                    <Icon name="Check" className="size-4" />{t("حفظ وترحيل")}
                  </Button>
                </>
              )}

      </PageActions>
      <Card>
        <CardHeader>
          <CardTitle>{t("بيانات القيد")}</CardTitle>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="date">{t("التاريخ")}</Label>
            <Input id="date" type="date" value={date} onChange={(e) => setDate(e.target.value)} />
          </div>
          <div className="space-y-2 sm:col-span-2">
            <Label htmlFor="desc">{t("البيان")}</Label>
            <Input id="desc" value={description} onChange={(e) => setDescription(e.target.value)} placeholder={t("وصف القيد")} />
          </div>
          <div className="space-y-2 sm:col-span-3">
            <Label htmlFor="ref">{t("المرجع (اختياري)")}</Label>
            <Input id="ref" value={reference} onChange={(e) => setReference(e.target.value)} placeholder={t("رقم مستند / مرجع")} />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>{t("البنود")}</CardTitle>
        </CardHeader>
        <CardContent>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-start">{t("الحساب")}</TableHead>
                <TableHead className="text-start">{t("البيان")}</TableHead>
                <TableHead className="text-start w-32">{t("مدين")}</TableHead>
                <TableHead className="text-start w-32">{t("دائن")}</TableHead>
                {costCenters.length > 0 && <TableHead className="text-start">{t("مركز التكلفة")}</TableHead>}
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l, i) => (
                <TableRow key={i}>
                  <TableCell>
                    <CellCombobox
                      selectedLabel={accountLabel.get(l.accountId) ?? ""}
                      options={accountOptions}
                      onSelect={(id) => update(i, { accountId: id })}
                      placeholder={t("ابحث عن الحساب…")}
                    />
                  </TableCell>
                  <TableCell>
                    <Input value={l.description} onChange={(e) => update(i, { description: e.target.value })} placeholder={t("بيان")} />
                  </TableCell>
                  <TableCell>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      value={l.debit}
                      onChange={(e) => update(i, { debit: e.target.value, credit: e.target.value ? "" : l.credit })}
                    />
                  </TableCell>
                  <TableCell>
                    <Input
                      type="number"
                      step="0.01"
                      min="0"
                      value={l.credit}
                      onChange={(e) => update(i, { credit: e.target.value, debit: e.target.value ? "" : l.debit })}
                    />
                  </TableCell>
                  {costCenters.length > 0 && (
                    <TableCell>
                      <CellCombobox
                        selectedLabel={costCenterLabel.get(l.costCenterId) ?? ""}
                        options={costCenterOptions}
                        onSelect={(id) => update(i, { costCenterId: id })}
                        placeholder={t("— اختياري —")}
                      />
                    </TableCell>
                  )}
                  <TableCell>
                    <Button type="button" variant="ghost" size="icon" onClick={() => removeLine(i)} disabled={lines.length <= 2}>
                      <Icon name="Trash2" className="size-4" />
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow className="font-bold">
                <TableCell colSpan={2}>{t("الإجمالي")}</TableCell>
                <TableCell>{fmt(totals.debit)}</TableCell>
                <TableCell>{fmt(totals.credit)}</TableCell>
                <TableCell colSpan={costCenters.length > 0 ? 2 : 1}>
                  <span className={totals.balanced ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}>
                    {totals.diff === 0 ? t("متوازن") : fill(t("فرق {0}"), [fmt(totals.diff)])}
                  </span>
                </TableCell>
              </TableRow>
            </TableFooter>
          </Table>

          <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
            <Button type="button" variant="outline" onClick={addLine}>
              <Icon name="Plus" className="size-4" />{t("إضافة بند")}
            </Button>

          </div>
        </CardContent>
      </Card>
    </div>
  );
}
