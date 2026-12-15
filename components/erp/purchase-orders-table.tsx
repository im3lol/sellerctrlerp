"use client";

import { formatErpDate } from "@/lib/erp/dates";

import Link from "next/link";
import { translateName, fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { Fragment, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { bulkPurchaseOrdersAction } from "@/app/actions/erp/purchase-orders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { PurchaseOrderRowMenu } from "@/components/erp/purchase-order-row-menu";

const fmt = (v: string | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date) => formatErpDate(d, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  CONFIRMED: { label: "مؤكّد", variant: "default" },
  PARTIALLY_RECEIVED: { label: "استلام جزئي", variant: "secondary" },
  RECEIVED: { label: "تم الاستلام", variant: "default" },
  INVOICED: { label: "مفوتر", variant: "default" },
  CLOSED: { label: "مغلق", variant: "secondary" },
  CANCELLED: { label: "ملغى", variant: "destructive" },
};

type ReturnRow = { id: string; number: string; date: Date; qty: number; status: string };
type Row = { id: string; number: string; date: Date; total: string | null; status: string; supplier: string | null; orderedQty: number; receivedQty: number; returned?: boolean; returns?: ReturnRow[]; poNeedsApproval?: boolean; poApproved?: boolean };

const RECEIVING = new Set(["CONFIRMED", "PARTIALLY_RECEIVED", "RECEIVED", "INVOICED"]);

export function PurchaseOrdersTable({ rows, canConfirm, canCreate }: { rows: Row[]; canConfirm: boolean; canCreate: boolean }) {
  const t = useT();
  const canAct = canConfirm || canCreate;
  const router = useRouter();
  const [pending, start] = useTransition();
  const [sel, setSel] = useState<Set<string>>(new Set());

  const toggle = (id: string) => setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const ids = rows.map((r) => r.id);
  const allSelected = ids.length > 0 && ids.every((id) => sel.has(id));
  const toggleAll = () => setSel(allSelected ? new Set() : new Set(ids));

  const bulk = (op: "confirm" | "cancel" | "delete") => {
    const verb = op === "confirm" ? t("تأكيد") : op === "cancel" ? t("إلغاء") : t("حذف");
    void (async () => {
      if (!(await confirm({ title: fill(t("{0} {1} أمر"), [verb, sel.size]), danger: op !== "confirm" }))) return;
      start(async () => {
        const r = await bulkPurchaseOrdersAction(op, [...sel]);
        if (r.ok) { toast.success(fill(t("تم {0} {1} أمر"), [verb, r.count ?? 0])); if (r.skipped?.length) toast.warning(r.skipped.join("؛ "), { duration: 12000 }); setSel(new Set()); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  return (
    <div className="space-y-3">
      {canAct && sel.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span className="font-medium">{sel.size.toLocaleString("ar-EG-u-nu-latn")} {t("محدّد")}</span>
          <div className="ms-auto flex gap-2">
            <Button size="sm" variant="outline" asChild>
              <a href={`/api/erp/purchases/orders/export?numbers=${encodeURIComponent(rows.filter((r) => sel.has(r.id)).map((r) => r.number).join(","))}`}>
                <Icon name="FileSpreadsheet" className="size-4" />{t("تنزيل Excel")}
              </a>
            </Button>
            {canConfirm && <Button size="sm" disabled={pending} onClick={() => bulk("confirm")}><Icon name="Check" className="size-4" />{t("تأكيد")}</Button>}
            {canConfirm && <Button size="sm" variant="outline" disabled={pending} onClick={() => bulk("cancel")}><Icon name="X" className="size-4" />{t("إلغاء")}</Button>}
            {canCreate && <Button size="sm" variant="ghost" disabled={pending} onClick={() => bulk("delete")}><Icon name="Trash2" className="size-4 text-destructive" />{t("حذف")}</Button>}
          </div>
        </div>
      )}
      <Table>
        <TableHeader>
          <TableRow>
            {canAct && <TableHead className="w-10"><Checkbox checked={allSelected} onCheckedChange={toggleAll} aria-label={t("تحديد الكل")} /></TableHead>}
            <TableHead className="text-start">{t("الرقم")}</TableHead>
            <TableHead className="text-start">{t("التاريخ")}</TableHead>
            <TableHead className="text-start">{t("المورد")}</TableHead>
            <TableHead className="text-start">{t("الإجمالي")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            <TableHead className="w-10" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const st = STATUS[r.status] ?? { label: r.status, variant: "secondary" as const };
            const pct = r.orderedQty > 0 ? Math.min(100, Math.round((r.receivedQty / r.orderedQty) * 100)) : 0;
            const showBar = RECEIVING.has(r.status);
            const full = pct >= 100;
            return (
              <Fragment key={r.id}>
                <TableRow data-state={sel.has(r.id) ? "selected" : undefined}>
                  {canAct && <TableCell><Checkbox checked={sel.has(r.id)} onCheckedChange={() => toggle(r.id)} aria-label={t("تحديد")} /></TableCell>}
                  <TableCell>
                    <Link href={`/purchases/orders/${encodeURIComponent(r.number)}`} className="hover:text-primary">{r.number}</Link>
                  </TableCell>
                  <TableCell>{dt(r.date)}</TableCell>
                  <TableCell className="max-w-[200px] truncate" title={translateName(r.supplier ?? "", t) || undefined}>{translateName(r.supplier ?? "—", t)}</TableCell>
                  <TableCell>{fmt(r.total)}</TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <div className="flex items-center gap-1"><Badge variant={st.variant}>{t(st.label)}</Badge>{r.returned && <Badge variant="destructive">{t("مرتجع")}</Badge>}</div>
                      {showBar && (
                        <div className="flex items-center gap-2">
                          <div className="h-1 w-20 overflow-hidden rounded-full bg-muted">
                            <div className={`h-full rounded-full ${full ? "bg-emerald-500" : "bg-amber-500"}`} style={{ width: pct === 0 ? "0%" : `${Math.max(pct, 4)}%` }} />
                          </div>
                          <span className="text-[11px] tabular-nums text-muted-foreground">{qty(r.receivedQty)}/{qty(r.orderedQty)}</span>
                        </div>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <PurchaseOrderRowMenu orderId={r.id} number={r.number} status={r.status} canManage={canCreate} poNeedsApproval={r.poNeedsApproval} poApproved={r.poApproved} />
                  </TableCell>
                </TableRow>
                {r.returns?.map((rt) => (
                  <TableRow key={rt.id} className="bg-destructive/5">
                    {canAct && <TableCell />}
                    <TableCell className="ps-8">
                      <Link href={`/purchases/returns/${encodeURIComponent(rt.number)}`} className="inline-flex items-center gap-1 text-muted-foreground hover:text-primary"><Icon name="Undo2" className="size-3.5" />{rt.number}</Link>
                      <span className="ms-2 text-destructive">{t("كمية مرتجعة:")} {qty(rt.qty)}</span>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{dt(rt.date)}</TableCell>
                    <TableCell className="text-muted-foreground">{translateName(r.supplier ?? "—", t)}</TableCell>
                    <TableCell className="text-muted-foreground">—</TableCell>
                    <TableCell><Badge variant="destructive">{rt.status === "POSTED" ? t("مرتجع") : t("مرتجع (مسودة)")}</Badge></TableCell>
                    <TableCell />
                  </TableRow>
                ))}
              </Fragment>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
