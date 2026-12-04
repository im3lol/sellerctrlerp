"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Edit, Loader2, Plus, Power, PowerOff } from "lucide-react";
import {
  createUnitOfMeasureAction,
  setUnitOfMeasureActiveAction,
  updateUnitOfMeasureAction,
} from "@/app/actions/erp/units-of-measure";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";

type Unit = {
  id: string;
  code: string;
  nameAr: string;
  nameEn: string;
  isActive: boolean;
  itemCount: number;
};

type Draft = { nameAr: string; nameEn: string; code: string };

const emptyDraft = (): Draft => ({ nameAr: "", nameEn: "", code: "" });

export function UnitsOfMeasureManager({ units, canManage }: { units: Unit[]; canManage: boolean }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [createOpen, setCreateOpen] = useState(false);
  const [renameUnit, setRenameUnit] = useState<Unit | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft);

  const closeCreate = () => {
    setCreateOpen(false);
    setDraft(emptyDraft());
  };

  const create = () => {
    start(async () => {
      const result = await createUnitOfMeasureAction(draft);
      if (!result.ok) {
        toast.error(result.error ?? t("تعذّر حفظ الوحدة"));
        return;
      }
      toast.success(t("تمت إضافة الوحدة"));
      closeCreate();
      router.refresh();
    });
  };

  const rename = () => {
    if (!renameUnit) return;
    if (draft.nameAr.trim() === renameUnit.nameAr && draft.nameEn.trim() === renameUnit.nameEn) {
      setRenameUnit(null);
      return;
    }
    start(async () => {
      const result = await updateUnitOfMeasureAction({
        id: renameUnit.id,
        nameAr: draft.nameAr,
        nameEn: draft.nameEn,
      });
      if (!result.ok) {
        toast.error(result.error ?? t("تعذّر حفظ الوحدة"));
        return;
      }
      toast.success(t("تم تعديل الوحدة"));
      setRenameUnit(null);
      router.refresh();
    });
  };

  const toggleActive = (unit: Unit) => {
    start(async () => {
      const result = await setUnitOfMeasureActiveAction({ id: unit.id, active: !unit.isActive });
      if (!result.ok) {
        toast.error(result.error ?? t("تعذّر حفظ الوحدة"));
        return;
      }
      toast.success(unit.isActive ? t("تم إيقاف الوحدة") : t("تم تفعيل الوحدة"));
      router.refresh();
    });
  };

  const openRename = (unit: Unit) => {
    setRenameUnit(unit);
    setDraft({ nameAr: unit.nameAr, nameEn: unit.nameEn, code: "" });
  };

  return (
    <Card>
      <CardContent className="p-0">
        <div className="flex items-center justify-between gap-3 p-4">
          <p className="text-sm text-muted-foreground">{t("الوحدات النشطة تظهر عند اختيار وحدة الصنف.")}</p>
          {canManage && (
            <Button size="sm" onClick={() => { setDraft(emptyDraft()); setCreateOpen(true); }}>
              <Plus className="size-4" />{t("إضافة وحدة")}
            </Button>
          )}
        </div>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead className="text-start">{t("الوحدة")}</TableHead>
              <TableHead className="text-start">{t("الاسم الإنجليزي")}</TableHead>
              <TableHead className="text-start">{t("الكود")}</TableHead>
              <TableHead className="text-start">{t("عدد الأصناف")}</TableHead>
              <TableHead className="text-start">{t("الحالة")}</TableHead>
              {canManage && <TableHead className="text-start">{t("إجراءات")}</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {units.length === 0 ? (
              <TableRow><TableCell colSpan={canManage ? 6 : 5} className="py-10 text-center text-muted-foreground">{t("لا توجد وحدات بعد.")}</TableCell></TableRow>
            ) : units.map((unit) => (
              <TableRow key={unit.id} className={unit.isActive ? undefined : "text-muted-foreground opacity-60"}>
                <TableCell className="font-medium">{unit.nameAr}</TableCell>
                <TableCell dir="ltr">{unit.nameEn || "—"}</TableCell>
                <TableCell className="font-mono text-xs" dir="ltr">{unit.code}</TableCell>
                <TableCell className="tabular-nums">{unit.itemCount.toLocaleString("ar-EG-u-nu-latn")}</TableCell>
                <TableCell><Badge variant={unit.isActive ? "default" : "outline"}>{unit.isActive ? t("فعّال") : t("غير مفعّلة")}</Badge></TableCell>
                {canManage && (
                  <TableCell className="flex gap-1">
                    <Button size="icon" variant="ghost" aria-label={t("تعديل")} disabled={pending} onClick={() => openRename(unit)}><Edit className="size-4" /></Button>
                    <Button size="sm" variant="ghost" disabled={pending} onClick={() => toggleActive(unit)}>
                      {unit.isActive ? <PowerOff className="size-4 text-destructive" /> : <Power className="size-4" />}
                      {unit.isActive ? t("إيقاف") : t("تفعيل")}
                    </Button>
                  </TableCell>
                )}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </CardContent>

      <UnitDialog
        open={createOpen}
        onOpenChange={(open) => !open && closeCreate()}
        title={t("إضافة وحدة")}
        draft={draft}
        onDraftChange={setDraft}
        onSubmit={create}
        pending={pending}
      />
      <UnitDialog
        open={!!renameUnit}
        onOpenChange={(open) => !open && setRenameUnit(null)}
        title={t("تعديل الوحدة")}
        draft={draft}
        onDraftChange={setDraft}
        onSubmit={rename}
        pending={pending}
        hideCode
      />
    </Card>
  );
}

function UnitDialog({ open, onOpenChange, title, draft, onDraftChange, onSubmit, pending, hideCode = false }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  draft: Draft;
  onDraftChange: (draft: Draft) => void;
  onSubmit: () => void;
  pending: boolean;
  hideCode?: boolean;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <div className="space-y-3">
          <div className="space-y-1.5"><Label htmlFor="unit-name-ar">{t("اسم الوحدة")} *</Label><Input id="unit-name-ar" value={draft.nameAr} onChange={(event) => onDraftChange({ ...draft, nameAr: event.target.value })} /></div>
          <div className="space-y-1.5"><Label htmlFor="unit-name-en">{t("الاسم الإنجليزي")}</Label><Input id="unit-name-en" dir="ltr" value={draft.nameEn} onChange={(event) => onDraftChange({ ...draft, nameEn: event.target.value })} /></div>
          {!hideCode && <div className="space-y-1.5"><Label htmlFor="unit-code">{t("الكود")}</Label><Input id="unit-code" dir="ltr" value={draft.code} placeholder={t("يتولّد تلقائياً")} onChange={(event) => onDraftChange({ ...draft, code: event.target.value })} /></div>}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={pending}>{t("إلغاء")}</Button>
          <Button onClick={onSubmit} disabled={pending}>{pending && <Loader2 className="size-4 animate-spin" />}{t("حفظ")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
