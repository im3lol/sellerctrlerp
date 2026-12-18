"use client";

import { formatErpDate } from "@/lib/erp/dates";

import { useLocale } from "@/lib/i18n/client";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import { bulkStockAdjustmentsAction, type AdjustmentsFilter } from "@/app/actions/erp/stock-adjustments";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Icon } from "@/components/icon";
import { StockRowActions } from "@/components/erp/stock-row-actions";
import { useSelection, BulkBar, SelectBox } from "@/components/erp/bulk-select";

type Row = {
  id: string;
  number: string;
  date: Date;
  totalValue: string | number | null;
  reason: string | null;
  status: string;
  count: number;
  delta: number;
};

const fmt = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const intl = (n: number) => n.toLocaleString("ar-EG-u-nu-latn");
const dt = (d: Date, locale: import("@/lib/i18n").Locale) => formatErpDate(d, locale === "en" ? "en-GB" : "ar-EG-u-nu-latn", { year: "numeric", month: "2-digit", day: "2-digit" });

export function AdjustmentsTable({ rows, canConfirm, canCreate, total, filter }: { rows: Row[]; canConfirm: boolean; canCreate: boolean; total: number; filter: AdjustmentsFilter }) {
  const t = useT();
  const locale = useLocale();
  const sel = useSelection(total);
  const pageIds = rows.map((r) => r.id);
  const showSelect = canConfirm || canCreate;
  const ops = [
    ...(canConfirm ? [{ op: "confirm", label: "ترحيل", icon: "Check" } as const] : []),
    ...(canCreate ? [{ op: "delete", label: "حذف", icon: "Trash2", danger: true } as const] : []),
  ];

  return (
    <>
      {showSelect && (
        <BulkBar
          ids={sel.ids}
          ops={ops}
          action={(op, ids, allPages) => bulkStockAdjustmentsAction(op, allPages ? [] : ids, allPages ? filter : undefined)}
          onDone={sel.clear}
          entity={t("تسوية")}
          all={{ total, active: sel.allPages, canOffer: sel.allOf(pageIds) && total > pageIds.length, onSelectAll: sel.selectAllPages }}
        />
      )}
      <Table>
        <TableHeader>
          <TableRow>
            {showSelect && (
              <TableHead className="w-10">
                <SelectBox checked={sel.allOf(pageIds)} indeterminate={sel.someOf(pageIds)} onChange={() => sel.togglePage(pageIds)} label={t("تحديد الكل")} />
              </TableHead>
            )}
            <TableHead className="text-start">{t("الرقم")}</TableHead>
            <TableHead className="text-start">{t("التاريخ")}</TableHead>
            <TableHead className="text-start">{t("الوصف")}</TableHead>
            <TableHead className="text-start">{t("عدد الأصناف")}</TableHead>
            <TableHead className="text-start">{t("صافي الفرق")}</TableHead>
            <TableHead className="text-start">{t("القيمة")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            <TableHead className="text-start"></TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const selectable = showSelect;
            return (
              <TableRow key={r.id} data-state={selectable && sel.has(r.id) ? "selected" : undefined}>
                {showSelect && (
                  <TableCell>
                    {selectable && <SelectBox checked={sel.has(r.id)} onChange={() => sel.toggle(r.id)} label={t("تحديد")} />}
                  </TableCell>
                )}
                <TableCell>
                  <Link href={`/inventory/adjustments/${encodeURIComponent(r.number)}`} className="font-mono hover:text-primary">{r.number}</Link>
                </TableCell>
                <TableCell className="whitespace-nowrap">{dt(r.date, locale)}</TableCell>
                <TableCell><Badge variant="secondary">{t(r.reason ?? "—")}</Badge></TableCell>
                <TableCell>{intl(r.count)}</TableCell>
                <TableCell className={r.delta < 0 ? "text-destructive" : r.delta > 0 ? "text-emerald-700 dark:text-emerald-400" : ""}>{r.delta > 0 ? "+" : ""}{intl(r.delta)}</TableCell>
                <TableCell>{fmt(r.totalValue)}</TableCell>
                <TableCell><Badge variant={r.status === "POSTED" ? "default" : r.status === "CANCELLED" ? "destructive" : "secondary"}>{r.status === "POSTED" ? t("مرحّل") : r.status === "CANCELLED" ? t("ملغي") : t("مسودة")}</Badge></TableCell>
                <TableCell>
                  <div className="flex items-center gap-2">
                    <Link href={`/inventory/adjustments/${encodeURIComponent(r.number)}`} className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-primary">
                      {r.status === "DRAFT" ? t("مراجعة وتأكيد") : t("عرض")}<Icon name="ChevronLeft" className="size-4" />
                    </Link>
                    {r.status === "POSTED" && canConfirm && <StockRowActions docId={r.id} docNumber={r.number} type="adjustment" status={r.status} canManage={false} canCancel />}
                  </div>
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </>
  );
}
