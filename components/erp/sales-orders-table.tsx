"use client";

import { formatErpDate } from "@/lib/erp/dates";

import Link from "next/link";
import { translateName, fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { Fragment, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "@/lib/i18n/toast";
import { bulkSalesOrdersAction, type SalesOrdersFilter } from "@/app/actions/erp/sales-orders";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Icon } from "@/components/icon";
import { confirm } from "@/components/erp/confirm";
import { SalesOrderRowMenu } from "@/components/erp/sales-order-row-menu";

const fmt = (v: string | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date) => formatErpDate(d, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  CONFIRMED: { label: "مؤكّد", variant: "default" },
  PARTIALLY_DELIVERED: { label: "تسليم جزئي", variant: "secondary" },
  DELIVERED: { label: "تم التسليم", variant: "default" },
  INVOICED: { label: "مفوتر", variant: "default" },
  CLOSED: { label: "مغلق", variant: "secondary" },
  CANCELLED: { label: "ملغى", variant: "destructive" },
};

type ReturnRow = { id: string; number: string; date: Date; qty: number; status: string };
type Row = { id: string; number: string; date: Date; total: string | null; status: string; customer: string | null; orderedQty: number; deliveredQty: number; returned?: boolean; returns?: ReturnRow[]; channel?: string; externalOrderId?: string | null; channelStatus?: string | null; fulfillmentType?: string | null };

const CHANNEL_LABEL: Record<string, string> = { AMAZON: "أمازون", NOON: "نون" };

// Raw marketplace order status → Arabic badge. معلق (pending payment/unshipped),
// مكتمل (shipped), ملغى (canceled), مسترد (refunded).
const CHANNEL_STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive"; cls?: string }> = {
  Pending: { label: "معلّق", variant: "secondary", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30" },
  Unshipped: { label: "معلّق", variant: "secondary", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30" },
  PartiallyShipped: { label: "شحن جزئي", variant: "secondary", cls: "bg-amber-500/15 text-amber-700 dark:text-amber-400 border-amber-500/30" },
  Shipped: { label: "مكتمل", variant: "default", cls: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-emerald-500/30" },
  Canceled: { label: "ملغى", variant: "destructive" },
  Refunded: { label: "مسترد", variant: "destructive" },
};

const DELIVERING = new Set(["CONFIRMED", "PARTIALLY_DELIVERED", "DELIVERED", "INVOICED"]);

export function SalesOrdersTable({ rows, canConfirm, canCreate, total, filter }: { rows: Row[]; canConfirm: boolean; canCreate: boolean; total: number; filter: SalesOrdersFilter }) {
  const t = useT();
  const canAct = canConfirm || canCreate;
  const router = useRouter();
  const [pending, start] = useTransition();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [allPages, setAllPages] = useState(false);

  const toggle = (id: string) => { setAllPages(false); setSel((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; }); };
  const ids = rows.map((r) => r.id);
  const allSelected = allPages || (ids.length > 0 && ids.every((id) => sel.has(id)));
  const toggleAll = () => { setAllPages(false); setSel(allSelected ? new Set() : new Set(ids)); };
  const count = allPages ? total : sel.size;
  const int = (n: number) => n.toLocaleString("ar-EG-u-nu-latn");

  const bulk = (op: "confirm" | "cancel" | "delete" | "deliver") => {
    const verb = op === "confirm" ? t("تأكيد") : op === "cancel" ? t("إلغاء") : op === "deliver" ? t("تحويل لإذن صرف") : t("حذف");
    void (async () => {
      if (!(await confirm({ title: fill(t("{0} {1} أمر"), [verb, int(count)]), danger: op !== "confirm" }))) return;
      start(async () => {
        const r = await bulkSalesOrdersAction(op, allPages ? [] : [...sel], allPages ? filter : undefined);
        if (r.ok) { toast.success(fill(t("تم {0} {1} أمر"), [verb, int(r.count ?? 0)])); if (r.skipped?.length) toast.warning(r.skipped.join("؛ "), { duration: 12000 }); if (r.warning) toast.warning(r.warning, { duration: 12000 }); setSel(new Set()); setAllPages(false); router.refresh(); }
        else toast.error(r.error ?? t("تعذّر التنفيذ"));
      });
    })();
  };

  return (
    <div className="space-y-3">
      {canAct && count > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span className="font-medium">{allPages ? fill(t("كل الـ{0} محدّد"), [int(total)]) : fill(t("{0} محدّد"), [int(sel.size)])}</span>
          {!allPages && allSelected && total > ids.length && (
            <button type="button" className="text-primary underline" onClick={() => setAllPages(true)}>{t("حدّد الكل (")}{int(total)}{t(") في كل الصفحات")}</button>
          )}
          <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => { setSel(new Set()); setAllPages(false); }}>{t("إلغاء التحديد")}</button>
          <div className="ms-auto flex gap-2">
            {canConfirm && <Button size="sm" disabled={pending} onClick={() => bulk("confirm")}><Icon name="Check" className="size-4" />{t("تأكيد")}</Button>}
            {canCreate && <Button size="sm" variant="outline" disabled={pending} onClick={() => bulk("deliver")} title={t("ينشئ إذن صرف مسودة لكل أمر مؤكّد بالكمية المتبقية")}><Icon name="Truck" className="size-4" />{t("تحويل لإذن صرف")}</Button>}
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
            <TableHead className="text-start">{t("العميل")}</TableHead>
            <TableHead className="text-start">{t("الإجمالي")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            <TableHead className="w-10" />
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const st = STATUS[r.status] ?? { label: r.status, variant: "secondary" as const };
            const pct = r.orderedQty > 0 ? Math.min(100, Math.round((r.deliveredQty / r.orderedQty) * 100)) : 0;
            const showBar = DELIVERING.has(r.status);
            const full = pct >= 100;
            return (
              <Fragment key={r.id}>
                <TableRow data-state={allPages || sel.has(r.id) ? "selected" : undefined}>
                  {canAct && <TableCell><Checkbox checked={allPages || sel.has(r.id)} onCheckedChange={() => toggle(r.id)} aria-label={t("تحديد")} /></TableCell>}
                  <TableCell>
                    <Link href={`/sales/orders/${encodeURIComponent(r.number)}`} className="hover:text-primary">{r.number}</Link>
                    {r.externalOrderId && (
                      <div className="mt-0.5 flex items-center gap-1">
                        {r.channel && CHANNEL_LABEL[r.channel] && <Badge variant="secondary" className="text-[10px]">{t(CHANNEL_LABEL[r.channel])}</Badge>}
                        {r.fulfillmentType && <Badge variant="outline" className="text-[10px]" title={t("قناة التنفيذ")}>{r.fulfillmentType}</Badge>}
                        {r.channelStatus && CHANNEL_STATUS[r.channelStatus] && (
                          <Badge variant={CHANNEL_STATUS[r.channelStatus].variant} className={`text-[10px] ${CHANNEL_STATUS[r.channelStatus].cls ?? ""}`}>
                            {t(CHANNEL_STATUS[r.channelStatus].label)}
                          </Badge>
                        )}
                        <span className="font-mono text-[11px] text-muted-foreground" dir="ltr">{r.externalOrderId}</span>
                      </div>
                    )}
                  </TableCell>
                  <TableCell>{dt(r.date)}</TableCell>
                  <TableCell className="max-w-[200px] truncate" title={translateName(r.customer ?? "", t) || undefined}>{translateName(r.customer ?? "—", t)}</TableCell>
                  <TableCell>{fmt(r.total)}</TableCell>
                  <TableCell>
                    <div className="space-y-1">
                      <div className="flex items-center gap-1"><Badge variant={st.variant}>{t(st.label)}</Badge>{r.returned && <Badge variant="destructive">{t("مرتجع")}</Badge>}</div>
                      {showBar && (
                        <div className="flex items-center gap-2">
                          <div className="h-1 w-20 overflow-hidden rounded-full bg-muted">
                            <div className={`h-full rounded-full ${full ? "bg-emerald-500" : "bg-amber-500"}`} style={{ width: pct === 0 ? "0%" : `${Math.max(pct, 4)}%` }} />
                          </div>
                          <span className="text-[11px] tabular-nums text-muted-foreground">{qty(r.deliveredQty)}/{qty(r.orderedQty)}</span>
                        </div>
                      )}
                    </div>
                  </TableCell>
                  <TableCell>
                    <SalesOrderRowMenu orderId={r.id} number={r.number} status={r.status} canManage={canCreate} />
                  </TableCell>
                </TableRow>
                {r.returns?.map((rt) => (
                  <TableRow key={rt.id} className="bg-destructive/5">
                    {canAct && <TableCell />}
                    <TableCell className="ps-8">
                      <Link href={`/sales/returns/${encodeURIComponent(rt.number)}`} className="inline-flex items-center gap-1 text-muted-foreground hover:text-primary"><Icon name="Undo2" className="size-3.5" />{rt.number}</Link>
                      <span className="ms-2 text-destructive">{t("كمية مرتجعة:")} {qty(rt.qty)}</span>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{dt(rt.date)}</TableCell>
                    <TableCell className="text-muted-foreground">{translateName(r.customer ?? "—", t)}</TableCell>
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
