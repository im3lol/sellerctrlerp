"use client";

import { formatErpDate } from "@/lib/erp/dates";

import { translateName } from "@/lib/i18n";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import { bulkReceiptVouchersAction, type ReceiptVouchersFilter } from "@/app/actions/erp/receipts";
import { bulkPaymentVouchersAction } from "@/app/actions/erp/payments";
import { VoucherDetailActions } from "@/components/erp/voucher-detail-actions";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { useSelection, BulkBar, SelectBox } from "@/components/erp/bulk-select";

export type VoucherRow = { id: string; number: string; date: Date; party: string | null; invoice: string | null; method: string; amount: string; status: string };
/** Both voucher list pages filter with the same shape (q/status/method/from/to). */
export type VouchersFilter = ReceiptVouchersFilter;

const METHOD: Record<string, string> = { CASH: "نقدي", BANK: "تحويل بنكي", CARD: "بطاقة", CHEQUE: "شيك" };
const fmt = (v: string | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dt = (d: Date) => formatErpDate(d, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

export function VouchersTable({ rows, canManage, type, total, filter }: { rows: VoucherRow[]; canManage: boolean; type: "receipt" | "payment"; total: number; filter: VouchersFilter }) {
  const t = useT();
  const sel = useSelection(total);
  const isReceipt = type === "receipt";
  const partyLabel = isReceipt ? t("العميل") : t("المورد");
  const invoiceBase = isReceipt ? "/sales/invoices" : "/purchases/invoices";
  const detailBase = isReceipt ? "/sales/receipts" : "/purchases/payments";
  const bulkAction = isReceipt ? bulkReceiptVouchersAction : bulkPaymentVouchersAction;

  const pageIds = rows.map((r) => r.id);
  const showSelect = canManage;

  return (
    <>
      {showSelect && (
        <BulkBar
          ids={sel.ids}
          ops={[{ op: "confirm", label: "تأكيد", icon: "Check" }, { op: "delete", label: "حذف", icon: "Trash2", danger: true }]}
          action={(op, ids, allPages) => bulkAction(op, allPages ? [] : ids, allPages ? filter : undefined)}
          onDone={sel.clear}
          entity={t("سند")}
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
            <TableHead className="text-start">{partyLabel}</TableHead>
            <TableHead className="text-start">{t("الفاتورة")}</TableHead>
            <TableHead className="text-start">{t("الطريقة")}</TableHead>
            <TableHead className="text-start">{t("المبلغ")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            {canManage && <TableHead className="text-start"></TableHead>}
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
                <TableCell className="font-mono"><Link href={`${detailBase}/${encodeURIComponent(r.number)}`} className="text-primary hover:underline">{r.number}</Link></TableCell>
                <TableCell>{dt(r.date)}</TableCell>
                <TableCell className="max-w-[200px] truncate" title={translateName(r.party ?? "", t) || undefined}>{translateName(r.party ?? "—", t)}</TableCell>
                <TableCell className="font-mono">{r.invoice ? <Link href={`${invoiceBase}/${encodeURIComponent(r.invoice)}`} className="text-primary hover:underline">{r.invoice}</Link> : "تحت الحساب"}</TableCell>
                <TableCell>{t(METHOD[r.method] ?? r.method)}</TableCell>
                <TableCell>{fmt(r.amount)}</TableCell>
                <TableCell><Badge variant={r.status === "POSTED" ? "default" : r.status === "REVERSED" ? "destructive" : "secondary"}>{r.status === "POSTED" ? t("مرحّل") : r.status === "REVERSED" ? t("معكوس") : t("مسودة")}</Badge></TableCell>
                {canManage && <TableCell><VoucherDetailActions id={r.id} number={r.number} type={type} status={r.status} canManage compact /></TableCell>}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </>
  );
}
