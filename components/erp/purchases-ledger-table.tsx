"use client";

import { formatErpDate } from "@/lib/erp/dates";

import { translateName } from "@/lib/i18n";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import type { LedgerRow, LedgerTotals } from "@/lib/erp/purchases-ledger";
import { fmtMoney, fmtQty } from "@/lib/format";

const LOC = "ar-EG-u-nu-latn";
const fmtDate = (d: Date) =>
  formatErpDate(d, LOC, { year: "numeric", month: "2-digit", day: "2-digit" });

const DOC = {
  ORDER:   { label: "أمر شراء",    cls: "bg-blue-50 text-blue-700 border-blue-200" },
  RECEIPT: { label: "إذن استلام",  cls: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  INVOICE: { label: "فاتورة شراء", cls: "bg-amber-50 text-amber-700 border-amber-200" },
  RETURN:  { label: "مرتجع",       cls: "bg-destructive/10 text-destructive border-destructive/20" },
} as const;

const STATUS: Record<string, string> = {
  DRAFT: "مسودة", CONFIRMED: "مؤكّد", RECEIVED: "مُستلم", PARTIALLY_RECEIVED: "مُستلم جزئياً",
  INVOICED: "مُفوتر", POSTED: "مُرحَّل", PARTIAL_PAID: "مدفوعة جزئياً",
  PAID: "مدفوعة", CLOSED: "مغلق", CANCELLED: "ملغاة",
};

function MoneyCell({ v }: { v: number | null }) {
  return v !== null ? (
    <span className="tabular-nums">{fmtMoney(v)}</span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );
}

function QtyCell({ v, strong }: { v: number | null; strong?: boolean }) {
  return v !== null ? (
    <span className={`tabular-nums${strong ? " font-medium" : ""}`}>{fmtQty(v)}</span>
  ) : (
    <span className="text-muted-foreground">—</span>
  );
}

export function PurchasesLedgerTable({
  rows,
  totals,
}: {
  rows: LedgerRow[];
  totals: LedgerTotals;
}) {
  const t = useT();
  return (
    <div className="overflow-x-auto rounded-lg border">
      <table className="w-full text-sm">
        <thead className="bg-muted/50 text-muted-foreground text-xs">
          <tr>
            <th className="px-3 py-2 text-start font-medium">{t("الرقم")}</th>
            <th className="px-3 py-2 text-start font-medium">{t("التاريخ")}</th>
            <th className="px-3 py-2 text-start font-medium">{t("المورد")}</th>
            <th className="px-3 py-2 text-start font-medium">{t("النوع")}</th>
            <th className="px-3 py-2 text-start font-medium">{t("الحالة")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("الكلي")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("المستلم")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("المرفوض")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("السعر")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("الشحن")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("الخصم")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("الضريبة")}</th>
            <th className="px-3 py-2 text-left font-medium">{t("الإجمالي")}</th>
          </tr>
        </thead>
        <tbody className="divide-y">
          {rows.map((r) => {
            const doc = DOC[r.docType];
            return (
              <tr key={r.id} className="hover:bg-muted/30 transition-colors">
                <td className="px-3 py-2">
                  <Link href={r.href} className="font-mono text-xs hover:text-primary">
                    {r.number}
                  </Link>
                </td>
                <td className="px-3 py-2 text-muted-foreground whitespace-nowrap">
                  {fmtDate(r.date)}
                </td>
                <td className="px-3 py-2 max-w-[140px] truncate" title={translateName(r.supplierName ?? "", t)}>
                  {translateName(r.supplierName ?? "", t)}
                </td>
                <td className="px-3 py-2">
                  <span className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${doc.cls}`}>
                    {t(doc.label)}
                  </span>
                </td>
                <td className="px-3 py-2 text-xs text-muted-foreground whitespace-nowrap">
                  {t(STATUS[r.status] ?? r.status)}
                </td>
                <td className="px-3 py-2 text-left"><QtyCell v={r.qtyTotal} strong /></td>
                <td className="px-3 py-2 text-left text-emerald-700"><QtyCell v={r.qtyReceived} /></td>
                <td className="px-3 py-2 text-left text-destructive"><QtyCell v={r.qtyRejected} /></td>
                <td className="px-3 py-2 text-left"><MoneyCell v={r.subtotal} /></td>
                <td className="px-3 py-2 text-left"><MoneyCell v={r.shipping} /></td>
                <td className="px-3 py-2 text-left"><MoneyCell v={r.discount} /></td>
                <td className="px-3 py-2 text-left"><MoneyCell v={r.tax} /></td>
                <td className="px-3 py-2 text-left font-medium"><MoneyCell v={r.total} /></td>
              </tr>
            );
          })}
        </tbody>
        <tfoot className="border-t-2 border-border bg-muted/40">
          <tr className="font-semibold text-sm">
            <td colSpan={5} className="px-3 py-2.5 text-start text-muted-foreground">
              {t(totals.label)}
            </td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtQty(totals.qtyTotal)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums text-emerald-700">{fmtQty(totals.qtyReceived)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums text-destructive">{fmtQty(totals.qtyRejected)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtMoney(totals.subtotal)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtMoney(totals.shipping)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtMoney(totals.discount)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtMoney(totals.tax)}</td>
            <td className="px-3 py-2.5 text-left tabular-nums">{fmtMoney(totals.total)}</td>
          </tr>
        </tfoot>
      </table>
    </div>
  );
}
