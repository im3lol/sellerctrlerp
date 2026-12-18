"use client";

import Link from "next/link";
import { formatErpDate } from "@/lib/erp/dates";

import { Badge } from "@/components/ui/badge";
import { useT } from "@/lib/i18n/client";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ExpenseRowActions } from "@/components/erp/expense-row-actions";
import { useSelection, BulkBar, SelectBox } from "@/components/erp/bulk-select";
import { bulkExpensesAction, type ExpensesFilter } from "@/app/actions/erp/expenses";

type Row = { id: string; number: string; date: Date; amount: string | null; status: string; payee: string | null; category: string | null; paidFrom: string | null };

const fmt = (v: string | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dt = (d: Date) => formatErpDate(d, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

export function ExpensesTable({ rows, canPost, canCreate, total, filter }: { rows: Row[]; canPost: boolean; canCreate: boolean; total: number; filter: ExpensesFilter }) {
  const t = useT();
  const sel = useSelection(total);
  const ids = rows.map((r) => r.id);
  const showSelect = canPost || canCreate;
  const ops = [
    ...(canPost ? [{ op: "confirm", label: "تأكيد", icon: "Check" } as const] : []),
    ...(canCreate ? [{ op: "delete", label: "حذف", icon: "Trash2", danger: true } as const] : []),
  ];

  return (
    <>
      {showSelect && (
        <BulkBar
          ids={sel.ids}
          ops={ops}
          action={(op, opIds, allPages) => bulkExpensesAction(op, allPages ? [] : opIds, allPages ? filter : undefined)}
          onDone={sel.clear}
          entity={t("مصروف")}
          all={{ total, active: sel.allPages, canOffer: sel.allOf(ids) && total > ids.length, onSelectAll: sel.selectAllPages }}
        />
      )}
      <Table>
        <TableHeader>
          <TableRow>
            {showSelect && (
              <TableHead className="w-10">
                <SelectBox checked={sel.allOf(ids)} indeterminate={sel.someOf(ids)} onChange={() => sel.togglePage(ids)} label={t("تحديد كل الصفحة")} />
              </TableHead>
            )}
            <TableHead className="text-start">{t("الرقم")}</TableHead>
            <TableHead className="text-start">{t("التاريخ")}</TableHead>
            <TableHead className="text-start">{t("البند")}</TableHead>
            <TableHead className="text-start">{t("المستفيد")}</TableHead>
            <TableHead className="text-start">{t("الدفع من")}</TableHead>
            <TableHead className="text-start">{t("المبلغ")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            {showSelect && <TableHead className="text-start">{t("إجراءات")}</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id} data-state={sel.has(r.id) ? "selected" : undefined}>
              {showSelect && (
                <TableCell>
                  <SelectBox checked={sel.has(r.id)} onChange={() => sel.toggle(r.id)} label={t("تحديد")} />
                </TableCell>
              )}
              <TableCell className="font-mono"><Link href={`/accounting/expenses/${encodeURIComponent(r.number)}`} className="text-primary hover:underline">{r.number}</Link></TableCell>
              <TableCell>{dt(r.date)}</TableCell>
              <TableCell>{r.category ?? "—"}</TableCell>
              <TableCell>{r.payee ?? "—"}</TableCell>
              <TableCell>{r.paidFrom ?? "—"}</TableCell>
              <TableCell>{fmt(r.amount)}</TableCell>
              <TableCell><Badge variant={r.status === "POSTED" ? "default" : r.status === "CANCELLED" ? "destructive" : "secondary"}>{r.status === "POSTED" ? t("مرحّل") : r.status === "CANCELLED" ? t("ملغي") : t("مسودة")}</Badge></TableCell>
              {showSelect && <TableCell><ExpenseRowActions id={r.id} number={r.number} status={r.status} canManage={canCreate || canPost} canCancel={canPost} /></TableCell>}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </>
  );
}
