import Link from "next/link";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { orgFiscalYearStartISO } from "@/lib/erp/fiscal";
import { supplierPurchasesReport } from "@/lib/erp/supplier-purchases-report";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReportShell } from "@/components/erp/report-shell";
import { ItemSalesFilters } from "@/components/erp/item-sales-filters";

const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function SupplierPurchasesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("purchases.view", async ({ orgId, permissions }) => {
    const sp = await searchParams;
    const from = one(sp.from) || (await orgFiscalYearStartISO(orgId));
    const to = one(sp.to) || new Date().toISOString().slice(0, 10);
    const search = one(sp.q).trim();

    const { rows, totals } = await supplierPurchasesReport(orgId, from, to, search);
    const qsStr = new URLSearchParams({ from, to, ...(search ? { q: search } : {}) }).toString();
    const receivedPct = totals.ordered > 0 ? (totals.received / totals.ordered) * 100 : 0;

    return (
      <ReportShell
        reportKey="purch-supplier-purchases"
        icon="PackageCheck"
        title={t("مشتريات الموردين")}
        subtitle={t("لكل مورد: إجمالي المشتريات والمستلم والمتبقي وتكلفة الاستيراد")}
        query={qsStr}
        permissions={permissions}
        filtersRaw={<ItemSalesFilters from={from} to={to} q={search} searchLabel="بحث بالمورد" />}
        kpis={[
          { label: "إجمالي المشتريات", value: fmt(totals.ordered), hint: `${totals.orders} ${t("أمر شراء")}` },
          { label: "إجمالي المستلم", value: fmt(totals.received), hint: `${receivedPct.toFixed(1)}%` },
          { label: "إجمالي المتبقي", value: fmt(totals.remaining), tone: "muted" },
          { label: "تكلفة الاستيراد", value: fmt(totals.landed), hint: `${totals.landedPct.toFixed(1)}% ${t("من المستلم")}` },
          { label: "التكلفة الإجمالية", value: fmt(totals.cost), hint: t("المستلم + الاستيراد") },
        ]}
      >
        <Card>
          <CardHeader>
            <CardTitle>{t("المشتريات حسب المورد")}</CardTitle>
            <CardDescription>
              {t("الفترة")} {from} {t("إلى")} {to} {t("— حسب تاريخ أمر الشراء، بالعملة الأساسية وبدون ضريبة. المتبقي لا يشمل الأوامر المغلقة، وتكلفة الاستيراد من القسائم المرحّلة فقط.")}
            </CardDescription>
          </CardHeader>
          <CardContent>
            {rows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{t("لا توجد أوامر شراء في هذه الفترة.")}</div>
            ) : (
              <Table>
                <TableHeader><TableRow>
                  <TableHead className="text-start">{t("المورد")}</TableHead>
                  <TableHead className="text-end">{t("الأوامر")}</TableHead>
                  <TableHead className="text-end">{t("إجمالي المشتريات")}</TableHead>
                  <TableHead className="text-end">{t("المستلم")}</TableHead>
                  <TableHead className="text-end">{t("المتبقي")}</TableHead>
                  <TableHead className="text-end">{t("تكلفة الاستيراد")}</TableHead>
                  <TableHead className="text-end">{t("% الاستيراد")}</TableHead>
                  <TableHead className="text-end">{t("التكلفة الإجمالية")}</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {rows.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="max-w-[280px] whitespace-normal">
                        <Link href={`/purchases/orders?${new URLSearchParams({ supplier: r.id, from, to })}`} className="hover:text-primary">
                          <span className="line-clamp-2 leading-snug" title={r.name}><span className="font-mono text-xs text-muted-foreground">{r.code}</span> {t(r.name)}</span>
                        </Link>
                      </TableCell>
                      <TableCell className="text-end tabular-nums">{r.orders}</TableCell>
                      <TableCell className="text-end tabular-nums font-medium">{fmt(r.ordered)}</TableCell>
                      <TableCell className="text-end tabular-nums">{fmt(r.received)}</TableCell>
                      <TableCell className={`text-end tabular-nums ${r.remaining > 0.005 ? "text-amber-700 dark:text-amber-400" : "text-muted-foreground"}`}>{fmt(r.remaining)}</TableCell>
                      <TableCell className={`text-end tabular-nums ${r.landed > 0 ? "" : "text-muted-foreground"}`}>{fmt(r.landed)}</TableCell>
                      <TableCell className="text-end tabular-nums text-xs text-muted-foreground">{r.received > 0 ? `${r.landedPct.toFixed(1)}%` : "—"}</TableCell>
                      <TableCell className="text-end tabular-nums font-medium">{fmt(r.cost)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
                <TableFooter>
                  <TableRow className="font-semibold">
                    <TableCell>{t("الإجمالي")}</TableCell>
                    <TableCell className="text-end tabular-nums">{totals.orders}</TableCell>
                    <TableCell className="text-end tabular-nums">{fmt(totals.ordered)}</TableCell>
                    <TableCell className="text-end tabular-nums">{fmt(totals.received)}</TableCell>
                    <TableCell className="text-end tabular-nums">{fmt(totals.remaining)}</TableCell>
                    <TableCell className="text-end tabular-nums">{fmt(totals.landed)}</TableCell>
                    <TableCell className="text-end tabular-nums text-xs">{totals.received > 0 ? `${totals.landedPct.toFixed(1)}%` : "—"}</TableCell>
                    <TableCell className="text-end tabular-nums">{fmt(totals.cost)}</TableCell>
                  </TableRow>
                </TableFooter>
              </Table>
            )}
          </CardContent>
        </Card>
      </ReportShell>
    );
  });
}
