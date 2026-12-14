"use client";

import { useEffect, useState, useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { toast } from "@/lib/i18n/toast";
import {
  listCountsAction, generateCountAction, getCountAction, saveCountAction,
  postCountAction, cancelCountAction, type CountDetail,
} from "@/app/actions/erp/cycle-count";
import { countSummary, canPost } from "@/lib/erp/cycle-count";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Badge } from "@/components/ui/badge";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";
import { selectCls } from "@/lib/utils";

export type Option = { id: string; label: string };
type ListRow = NonNullable<Awaited<ReturnType<typeof listCountsAction>>["rows"]>[number];

const money = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });

const STATUS: Record<string, { label: string; tone: "secondary" | "outline" | "destructive" }> = {
  DRAFT: { label: "ورقة جاهزة", tone: "outline" },
  COUNTED: { label: "معدود", tone: "outline" },
  POSTED: { label: "مُرحّل", tone: "secondary" },
  CANCELLED: { label: "ملغي", tone: "destructive" },
};

/**
 * Cycle counting. The sheet is ordered by bin, so it is one walk through the aisles;
 * the book quantity is hidden while counting, because a counter who can see the expected
 * number tends to find it.
 */
export function CycleCountManager({ warehouses, canManage, canPost: mayPost }: {
  warehouses: Option[]; canManage: boolean; canPost: boolean;
}) {
  const t = useT();
  const [rows, setRows] = useState<ListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, start] = useTransition();

  const [gen, setGen] = useState({ warehouseId: warehouses[0]?.id ?? "", method: "VALUE", limit: "25" });
  const [open, setOpen] = useState<CountDetail | null>(null);
  const [counts, setCounts] = useState<Record<string, string>>({});
  const [blind, setBlind] = useState(true);

  const load = () => {
    setLoading(true);
    void listCountsAction().then((r) => {
      setLoading(false);
      if (!r.ok) { toast.error(r.error ?? t("تعذّر التحميل")); return; }
      setRows(r.rows ?? []);
    });
  };
  useEffect(() => { load(); }, []);

  const openSession = (id: string) =>
    void getCountAction(id).then((r) => {
      if (!r.ok || !r.detail) { toast.error(r.error ?? t("تعذّر الفتح")); return; }
      setOpen(r.detail);
      setCounts(Object.fromEntries(r.detail.lines.map((l) => [l.itemId, l.countedQty == null ? "" : String(l.countedQty)])));
    });

  const generate = () => {
    if (!gen.warehouseId) return toast.error("اختر المستودع");
    start(async () => {
      const r = await generateCountAction({
        warehouseId: gen.warehouseId,
        method: gen.method as "VALUE" | "MOVEMENT",
        limit: Number(gen.limit) || 25,
      });
      if (!r.ok) { toast.error(r.error ?? t("تعذّر الإنشاء")); return; }
      toast.success(fill(t("ورقة {0} — {1} صنف"), [r.number, r.count]));
      load();
      if (r.id) openSession(r.id);
    });
  };

  const saveCounts = () => {
    if (!open) return;
    start(async () => {
      const r = await saveCountAction({
        sessionId: open.session.id,
        counts: open.lines.map((l) => ({
          itemId: l.itemId,
          countedQty: counts[l.itemId] === "" || counts[l.itemId] == null ? null : Number(counts[l.itemId]),
        })),
      });
      if (r.ok) { toast.success("تم الحفظ"); openSession(open.session.id); load(); }
      else toast.error(r.error ?? t("تعذّر الحفظ"));
    });
  };

  const post = () =>
    void (async () => {
      if (!open) return;
      const shaped = open.lines.map((l) => ({
        itemId: l.itemId, systemQty: l.systemQty, unitCost: l.unitCost,
        countedQty: counts[l.itemId] === "" || counts[l.itemId] == null ? null : Number(counts[l.itemId]),
      }));
      const blocked = canPost(shaped);
      if (blocked) return toast.error(blocked);
      const s = countSummary(shaped);
      const go = await confirm({
        danger: true,
        title: fill(t("ترحيل جرد {0}؟"), [open.session.number]),
        description: fill(t("هيتعمل تسوية مخزون بـ{0} فرق، صافي أثرها {1} ج.م — وده بيتقيّد في الدفاتر."), [s.counted - s.matched, money(s.netValue)]),
        confirmText: "رحّل التسوية", cancelText: "رجوع",
      });
      if (!go) return;
      start(async () => {
        const r = await postCountAction(open.session.id);
        if (r.ok) { toast.success(fill(t("تم الترحيل عبر تسوية {0}"), [r.adjustmentNumber ?? ""])); setOpen(null); load(); }
        else toast.error(r.error ?? t("تعذّر الترحيل"));
      });
    })();

  const cancel = (row: ListRow) =>
    void (async () => {
      const go = await confirm({ danger: true, title: fill(t("إلغاء {0}؟"), [row.number]), description: "الورقة هتتقفل من غير تسوية.", confirmText: "ألغِ", cancelText: "رجوع" });
      if (!go) return;
      start(async () => {
        const r = await cancelCountAction(row.id);
        if (r.ok) { toast.success("تم الإلغاء"); load(); setOpen(null); }
        else toast.error(r.error ?? t("تعذّر الإلغاء"));
      });
    })();

  if (open) {
    const live = countSummary(open.lines.map((l) => ({
      itemId: l.itemId, systemQty: l.systemQty, unitCost: l.unitCost,
      countedQty: counts[l.itemId] === "" || counts[l.itemId] == null ? null : Number(counts[l.itemId]),
    })));
    const editable = open.session.status === "DRAFT" || open.session.status === "COUNTED";

    return (
      <div className="space-y-6">
        <Card>
          <CardHeader>
            <div className="flex w-full flex-wrap items-start justify-between gap-3">
              <div>
                <CardTitle>{open.session.number}</CardTitle>
                <CardDescription>
                  {t(open.session.warehouseName)} · {open.session.date} · {fill(t("{0} صنف — مرتّبة بترتيب المشي في المخزن"), [open.lines.length])}
                </CardDescription>
              </div>
              <div className="flex flex-wrap gap-2">
                <Badge variant={STATUS[open.session.status]?.tone ?? "outline"}>{t(STATUS[open.session.status]?.label ?? open.session.status)}</Badge>
                {canManage && editable && (
                  <Button size="sm" variant="outline" onClick={saveCounts} disabled={pending}>
                    <Icon name="Check" className="size-4" />{t("احفظ العدّ")}
                  </Button>
                )}
                {mayPost && editable && (
                  <Button size="sm" onClick={post} disabled={pending}>
                    <Icon name="Upload" className="size-4" />{t("رحّل الفروق")}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setOpen(null)}>{t("رجوع")}</Button>
              </div>
            </div>
          </CardHeader>
          <CardContent className="flex flex-wrap gap-6 text-sm">
            <div><div className="text-muted-foreground">{t("اتعدّ")}</div><div className="font-bold tabular-nums">{live.counted} / {live.total}</div></div>
            <div><div className="text-muted-foreground">{t("مطابق")}</div><div className="font-bold tabular-nums">{live.matched}</div></div>
            <div><div className="text-muted-foreground">{t("الدقة")}</div><div className="font-bold tabular-nums">{live.accuracy == null ? "—" : `${live.accuracy}%`}</div></div>
            <div><div className="text-muted-foreground">{t("عجز")}</div><div className="font-bold tabular-nums text-destructive">{money(live.shortageValue)}</div></div>
            <div><div className="text-muted-foreground">{t("زيادة")}</div><div className="font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{money(live.surplusValue)}</div></div>
            <label className="ms-auto flex cursor-pointer items-center gap-2">
              <input type="checkbox" className="size-4 rounded border-input" checked={blind} onChange={(e) => setBlind(e.target.checked)} />
              {t("جرد أعمى (إخفاء رصيد الدفاتر)")}
            </label>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("ورقة العدّ")}</CardTitle>
            <CardDescription>
              {t("الجرد الأعمى بيخفي رصيد الدفاتر أثناء العدّ — اللي بيشوف الرقم المتوقّع بيلاقيه.")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="rounded-xl border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-start">{t("الموقع")}</TableHead>
                    <TableHead className="text-start">{t("الصنف")}</TableHead>
                    {!blind && <TableHead className="text-start">{t("الدفاتر")}</TableHead>}
                    <TableHead className="w-32 text-start">{t("المعدود")}</TableHead>
                    {!blind && <TableHead className="text-start">{t("الفرق")}</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  <PaginatedTableRows rows={open.lines.map((l) => {
                    const raw = counts[l.itemId];
                    const counted = raw === "" || raw == null ? null : Number(raw);
                    const diff = counted == null ? null : counted - l.systemQty;
                    return (
                      <TableRow key={l.itemId}>
                        <TableCell className="font-mono text-xs" dir="ltr">{l.binCode ?? "—"}</TableCell>
                        <TableCell>
                          <div className="font-medium">{t(l.name)}</div>
                          <div className="font-mono text-xs text-muted-foreground" dir="ltr">{l.code}</div>
                        </TableCell>
                        {!blind && <TableCell className="tabular-nums text-muted-foreground">{qf(l.systemQty)}</TableCell>}
                        <TableCell>
                          <Input
                            type="number" step="any" min="0" className="w-28 tabular-nums"
                            disabled={!canManage || !editable || pending}
                            value={raw ?? ""}
                            onChange={(e) => setCounts((c) => ({ ...c, [l.itemId]: e.target.value }))}
                          />
                        </TableCell>
                        {!blind && (
                          <TableCell className={`tabular-nums ${diff == null ? "" : diff === 0 ? "text-muted-foreground" : diff > 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>
                            {diff == null ? "—" : diff > 0 ? `+${qf(diff)}` : qf(diff)}
                          </TableCell>
                        )}
                      </TableRow>
                    );
                  })} />
                </TableBody>
              </Table>
            </div>
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {canManage && (
        <Card>
          <CardHeader>
            <CardTitle>{t("ورقة جرد جديدة")}</CardTitle>
            <CardDescription>
              {t("«بالقيمة» بتختار الأصناف اللي الخطأ فيها بيكلّف أكتر · «بالحركة» بتختار اللي بتتحرّك كتير فالخطأ بيتسلّل ليها. الصنف اللي معدّش قبل كده بييجي الأول دايماً.")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-2">
                <Label>{t("المستودع")}</Label>
                <select className={`${selectCls} w-52`} value={gen.warehouseId} onChange={(e) => setGen((g) => ({ ...g, warehouseId: e.target.value }))}>
                  {warehouses.map((w) => <option key={w.id} value={w.id}>{t(w.label)}</option>)}
                </select>
              </div>
              <div className="space-y-2">
                <Label>{t("الاختيار")}</Label>
                <select className={`${selectCls} w-40`} value={gen.method} onChange={(e) => setGen((g) => ({ ...g, method: e.target.value }))}>
                  <option value="VALUE">{t("بالقيمة")}</option>
                  <option value="MOVEMENT">{t("بالحركة")}</option>
                </select>
              </div>
              <div className="space-y-2"><Label>{t("عدد الأصناف")}</Label>
                <Input type="number" min="1" max="500" className="w-28" value={gen.limit}
                  onChange={(e) => setGen((g) => ({ ...g, limit: e.target.value }))} /></div>
              <Button onClick={generate} disabled={pending}><Icon name="Plus" className="size-4" />{t("اطلع الورقة")}</Button>
            </div>
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader>
          <CardTitle>{t("الجرد الدوري")}</CardTitle>
          <CardDescription>{loading ? t("جارٍ التحميل…") : fill(t("{0} ورقة"), [rows.length])}</CardDescription>
        </CardHeader>
        <CardContent>
          {rows.length === 0 && !loading ? (
            <p className="text-sm text-muted-foreground">
              {t("مفيش أوراق جرد. الجرد الدوري بيعدّ شريحة كل أسبوع بدل ما تقفل المخزن يوم كامل مرة في السنة.")}
            </p>
          ) : (
            <div className="rounded-xl border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-start">{t("الرقم")}</TableHead>
                    <TableHead className="text-start">{t("التاريخ")}</TableHead>
                    <TableHead className="text-start">{t("المستودع")}</TableHead>
                    <TableHead className="text-start">{t("أصناف")}</TableHead>
                    <TableHead className="text-start">{t("الحالة")}</TableHead>
                    <TableHead className="w-28" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-mono text-xs">{r.number}</TableCell>
                      <TableCell className="text-xs" dir="ltr">{r.date}</TableCell>
                      <TableCell>{t(r.warehouseName)}</TableCell>
                      <TableCell className="tabular-nums">{r.lines}</TableCell>
                      <TableCell><Badge variant={STATUS[r.status]?.tone ?? "outline"}>{t(STATUS[r.status]?.label ?? r.status)}</Badge></TableCell>
                      <TableCell className="flex gap-1">
                        <Button size="sm" variant="outline" onClick={() => openSession(r.id)}>{t("افتح")}</Button>
                        {canManage && r.status !== "POSTED" && r.status !== "CANCELLED" && (
                          <Button size="icon" variant="ghost" aria-label={t("إلغاء")} onClick={() => cancel(r)}>
                            <Icon name="Ban" className="size-4 text-destructive" />
                          </Button>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
