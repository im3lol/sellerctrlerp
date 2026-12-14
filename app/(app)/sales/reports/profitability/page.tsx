import { and, eq, gte, inArray, isNull, lte, sql } from "drizzle-orm";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { orgFiscalYearStartISO } from "@/lib/erp/fiscal";
import { db } from "@/lib/db";
import { salesInvoices, salesInvoiceLines, items, stockMovements, salesReturns, salesReturnLines } from "@/db/schema";
import { buildProfitability } from "@/lib/erp/profitability";
import { getSettlementFeesByItem } from "@/lib/erp/item-pnl";
import { BarChart } from "@/components/charts/bar-chart";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReportShell } from "@/components/erp/report-shell";
import { ItemSalesFilters } from "@/components/erp/item-sales-filters";

const fmt = (v: unknown) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyf = (v: unknown) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const pct = (n: number) => `${n.toFixed(1)}%`;

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const POSTED = ["POSTED", "PARTIAL_PAID", "PAID"];
// Outbound stock issues that represent a sale's cost of goods (DELIVERY for the
// order→delivery→invoice flow, SALES_INVOICE for standalone invoices); SALES_RETURN
// brings goods back (reverses COGS). Never double-counts: each sale issues stock once.
const SALE_REFS = ["DELIVERY", "SALES_INVOICE", "SALES_RETURN"];

export default async function ProfitabilityReportPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("reports.view", async ({ orgId, permissions }) => {
    const sp = await searchParams;
    const from = one(sp.from) || (await orgFiscalYearStartISO(orgId));
    const to = one(sp.to) || new Date().toISOString().slice(0, 10);
    const search = one(sp.q).trim().toLowerCase();
    // Target margin for the suggested-price column. Query-string driven so the print and
    // Excel links carry it too and all three agree.
    const targetMargin = Math.min(95, Math.max(0, Number(one(sp.margin)) || 25));
    const fromD = new Date(from), toD = new Date(to + "T23:59:59");

    const [revRows, cogsRows, returnRows, feesByItem] = await Promise.all([
      db.select({
        itemId: salesInvoiceLines.itemId, code: items.code, name: items.nameAr,
        qty: sql<string>`sum(${salesInvoiceLines.quantity})`,
        // Net of VAT — VAT is pass-through, not margin.
        revenue: sql<string>`sum(${salesInvoiceLines.totalAmount} - ${salesInvoiceLines.taxAmount})`,
      })
        .from(salesInvoiceLines)
        .innerJoin(salesInvoices, eq(salesInvoices.id, salesInvoiceLines.salesInvoiceId))
        .innerJoin(items, eq(items.id, salesInvoiceLines.itemId))
        .where(and(eq(salesInvoices.organizationId, orgId), inArray(salesInvoices.status, POSTED), gte(salesInvoices.date, fromD), lte(salesInvoices.date, toD)))
        .groupBy(salesInvoiceLines.itemId, items.code, items.nameAr),
      db.select({
        itemId: stockMovements.itemId,
        cogs: sql<string>`sum(case when ${stockMovements.type} = 'OUT' then ${stockMovements.totalCost} else -${stockMovements.totalCost} end)`,
      })
        .from(stockMovements)
        .where(and(eq(stockMovements.organizationId, orgId), inArray(stockMovements.referenceType, SALE_REFS), gte(stockMovements.date, fromD), lte(stockMovements.date, toD)))
        .groupBy(stockMovements.itemId),
      // Money (invoice) returns reduce revenue; deliveryNoteId IS NULL = money return.
      // totalAmount on a return line is quantity×unitPrice (net of VAT).
      db.select({
        itemId: salesReturnLines.itemId,
        revenue: sql<string>`sum(${salesReturnLines.totalAmount})`,
      })
        .from(salesReturnLines)
        .innerJoin(salesReturns, eq(salesReturns.id, salesReturnLines.salesReturnId))
        .where(and(eq(salesReturns.organizationId, orgId), eq(salesReturns.status, "POSTED"), isNull(salesReturns.deliveryNoteId), sql`${salesReturns.salesInvoiceId} is not null`, gte(salesReturns.date, fromD), lte(salesReturns.date, toD)))
        .groupBy(salesReturnLines.itemId),
      // ACTUAL Amazon fees deducted in settlements over the period, mapped to items by
      // normalized SKU → item_codes — real charges, not the pre-sale estimate.
      getSettlementFeesByItem(orgId, fromD, toD),
    ]);

    const cogsByItem = new Map(cogsRows.map((r) => [r.itemId, Number(r.cogs ?? 0)]));
    const returnsByItem = new Map(returnRows.map((r) => [r.itemId, Number(r.revenue ?? 0)]));
    let list = buildProfitability(
      revRows.map((r) => ({ itemId: r.itemId, code: r.code, name: r.name, qty: Number(r.qty ?? 0), revenue: Number(r.revenue ?? 0) })),
      returnsByItem, cogsByItem, feesByItem, targetMargin,
    );
    if (search) list = list.filter((r) => r.code?.toLowerCase().includes(search) || r.name?.toLowerCase().includes(search));
    list.sort((a, b) => b.profit - a.profit);

    const tRevenue = list.reduce((s, r) => s + r.revenue, 0);
    const tCogs = list.reduce((s, r) => s + r.cogs, 0);
    const tProfit = tRevenue - tCogs;
    const tMargin = tRevenue > 0 ? (tProfit / tRevenue) * 100 : 0;
    const tFees = list.reduce((s, r) => s + r.fees, 0);
    const tNet = tProfit - tFees;
    const hasFees = tFees > 0;

    const qs = new URLSearchParams({ from, to, margin: String(targetMargin) });
    if (search) qs.set("q", search);
    // A break-even without fees is not a break-even. The settlement arrives days after
    // the sale, so say which rows are still missing theirs instead of showing a number
    // that looks complete.
    const missingFees = list.filter((r) => r.qty > 0 && r.fees === 0).length;

    return (
      <ReportShell
        reportKey="sales-profit"
        icon="TrendingUp"
        title={t("ربحية المنتجات")}
        subtitle={t("الإيراد والتكلفة والربح الإجمالي لكل صنف")}
        query={qs.toString()}
        permissions={permissions}
        filtersRaw={
          <div className="space-y-3">
            <ItemSalesFilters from={from} to={to} q={search} />
            {/* The marketplace view is a separate page rather than two more tables here:
                it answers a different question (what Amazon charged, per order and per
                SKU) and a four-table page is not a report anyone reads. */}
            <a href={`/sales/reports/marketplace-pnl?from=${from}&to=${to}`}
              className="flex items-center justify-between gap-4 rounded-xl border bg-muted/30 px-4 py-3 text-sm hover:bg-muted/60">
              <span>
                <span className="font-medium">{t("ربحية المنصة — بالطلب وبالمنتج")}</span>
                <span className="ms-2 text-muted-foreground">{t("رسوم أمازون الفعلية لكل طلب ولكل SKU، شاملة الحركات المؤجّلة")}</span>
              </span>
              <span className="text-muted-foreground">←</span>
            </a>
          </div>
        }
        kpis={[
          { label: "صافي الإيراد", value: fmt(tRevenue), hint: "بدون ضريبة" },
          { op: "−" },
          { label: "تكلفة البضاعة المباعة", value: fmt(tCogs) },
          ...(hasFees ? [
            { op: "−" as const },
            { label: "رسوم أمازون الفعلية", value: fmt(tFees), tone: "muted" as const },
          ] : []),
          { op: "=" },
          hasFees
            ? { label: "صافي الربح بعد الرسوم", value: fmt(tNet), tone: tNet >= 0 ? "profit" as const : "loss" as const, hint: fill(t("هامش {0}"), [pct(tMargin)]) }
            : { label: "الربح الإجمالي", value: fmt(tProfit), tone: tProfit >= 0 ? "profit" as const : "loss" as const, hint: fill(t("هامش {0}"), [pct(tMargin)]) },
        ]}
        chartTitle={list.length > 0 ? t("أعلى ٨ أصناف ربحًا") : undefined}
        chart={list.length > 0 ? (
          <BarChart data={list.slice(0, 8).map((r) => ({ label: r.name ?? r.code ?? "—", value: r.profit }))}
            valueLabel={t("الربح")} money height={240}
            colors={list.slice(0, 8).map((r) => (r.profit >= 0 ? "#008300" : "#e34948"))} />
        ) : undefined}
      >
        <Card>
          <CardHeader>
            <CardTitle>{t("الربحية حسب الصنف")}</CardTitle>
            <CardDescription>{t("الفترة")} {from} {t("إلى")} {to} {t("— التكلفة من إذون الصرف/الفواتير المرحّلة (قد تختلف توقيتاً عن الإيراد في دورة التسليم-ثم-الفوترة).")}</CardDescription>
          </CardHeader>
          <CardContent>
            {list.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{t("لا توجد مبيعات في هذه الفترة.")}</div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-start">#</TableHead>
                    <TableHead className="text-start">{t("الصنف")}</TableHead>
                    <TableHead className="text-end">{t("الكمية")}</TableHead>
                    <TableHead className="text-end">{t("صافي الإيراد")}</TableHead>
                    <TableHead className="text-end">{t("التكلفة")}</TableHead>
                    <TableHead className="text-end">{t("الربح")}</TableHead>
                    <TableHead className="text-end">{t("الهامش")}</TableHead>
                    {hasFees && <TableHead className="text-end">{t("رسوم أمازون الفعلية")}</TableHead>}
                    {hasFees && <TableHead className="text-end">{t("الصافي بعد الرسوم")}</TableHead>}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((r, i) => (
                    <TableRow key={r.code ?? i}>
                      <TableCell className="text-muted-foreground">{i + 1}</TableCell>
                      <TableCell className="max-w-[320px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={r.name ?? undefined}><span className="font-mono text-xs text-muted-foreground">{r.code}</span> {t(r.name ?? "")}</div></TableCell>
                      <TableCell className="text-end tabular-nums">{qtyf(r.qty)}</TableCell>
                      <TableCell className="text-end tabular-nums">{fmt(r.revenue)}</TableCell>
                      <TableCell className="text-end tabular-nums text-muted-foreground">{fmt(r.cogs)}</TableCell>
                      <TableCell className={`text-end tabular-nums font-medium ${r.profit >= 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{fmt(r.profit)}</TableCell>
                      <TableCell className="text-end tabular-nums">{pct(r.margin)}</TableCell>
                      {hasFees && <TableCell className="text-end tabular-nums text-muted-foreground">{r.fees > 0 ? fmt(r.fees) : "—"}</TableCell>}
                      {hasFees && <TableCell className={`text-end tabular-nums font-medium ${r.netProfit >= 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{r.fees > 0 ? fmt(r.netProfit) : "—"}</TableCell>}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle>{t("ربحية القطعة الواحدة")}</CardTitle>
            <CardDescription>
              {t("متوسط سعر البيع الفعلي مقابل سعر التعادل — التكلفة الشاملة للقطعة زائد رسوم أمازون الفعلية. أي صنف فرقه بالسالب بتبيعه بأقل مما يكلّفك.")}
              {missingFees > 0 && (
                <span className="text-amber-700 dark:text-amber-400"> · {qtyf(missingFees)} {t("صنف لسه مافيش عليه تسوية أمازون — سعر تعادله ناقص الرسوم.")}</span>
              )}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {list.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{t("لا توجد مبيعات في هذه الفترة.")}</div>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-start">{t("الصنف")}</TableHead>
                    <TableHead className="text-end">{t("الكمية")}</TableHead>
                    <TableHead className="text-end">{t("متوسط سعر البيع")}</TableHead>
                    <TableHead className="text-end">{t("التكلفة/وحدة")}</TableHead>
                    <TableHead className="text-end">{t("رسوم أمازون/وحدة")}</TableHead>
                    <TableHead className="text-end">{t("سعر التعادل")}</TableHead>
                    <TableHead className="text-end">{t("الفرق")}</TableHead>
                    <TableHead className="text-end">{t("السعر المقترح (")}{qtyf(targetMargin)}%)</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((r, i) => (
                    <TableRow key={`u-${r.code ?? i}`}>
                      <TableCell className="max-w-[300px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={r.name ?? undefined}><span className="font-mono text-xs text-muted-foreground">{r.code}</span> {t(r.name ?? "")}</div></TableCell>
                      <TableCell className="text-end tabular-nums">{qtyf(r.qty)}</TableCell>
                      <TableCell className="text-end tabular-nums font-medium">{fmt(r.avgSellPrice)}</TableCell>
                      <TableCell className="text-end tabular-nums text-muted-foreground">{fmt(r.unitCost)}</TableCell>
                      <TableCell className="text-end tabular-nums text-muted-foreground">{r.fees > 0 ? fmt(r.unitFees) : "—"}</TableCell>
                      <TableCell className="text-end tabular-nums font-medium">{fmt(r.breakEven)}</TableCell>
                      <TableCell className={`text-end tabular-nums font-medium ${r.gap >= 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{fmt(r.gap)}</TableCell>
                      <TableCell className="text-end tabular-nums">{r.suggested > 0 ? fmt(r.suggested) : "—"}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </ReportShell>
    );
  });
}
