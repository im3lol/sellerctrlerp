import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { orgFiscalYearStartISO } from "@/lib/erp/fiscal";
import { db } from "@/lib/db";
import { journalEntryLines, journalEntries, accounts, costCenters } from "@/db/schema";
import { GroupedBarChart } from "@/components/charts/grouped-bar-chart";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ReportShell } from "@/components/erp/report-shell";
import { ItemSalesFilters } from "@/components/erp/item-sales-filters";

const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const pct = (n: number) => `${n.toFixed(1)}%`;

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function CostCenterReportPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("accounting.view", async ({ orgId , permissions }) => {
    const sp = await searchParams;
    const from = one(sp.from) || (await orgFiscalYearStartISO(orgId));
    const to = one(sp.to) || new Date().toISOString().slice(0, 10);
    const search = one(sp.q).trim().toLowerCase();
    const fromD = new Date(from), toD = new Date(to + "T23:59:59");

    const rows = await db
      .select({
        code: costCenters.code, name: costCenters.nameAr,
        revenue: sql<string>`sum(case when ${accounts.type} = 'REVENUE' then ${journalEntryLines.credit} - ${journalEntryLines.debit} else 0 end)`,
        expense: sql<string>`sum(case when ${accounts.type} = 'EXPENSE' then ${journalEntryLines.debit} - ${journalEntryLines.credit} else 0 end)`,
      })
      .from(journalEntryLines)
      .innerJoin(journalEntries, eq(journalEntries.id, journalEntryLines.journalEntryId))
      .innerJoin(accounts, eq(accounts.id, journalEntryLines.accountId))
      .leftJoin(costCenters, eq(costCenters.id, journalEntryLines.costCenterId))
      .where(and(
        eq(journalEntries.organizationId, orgId), eq(journalEntries.status, "POSTED"),
        inArray(accounts.type, ["REVENUE", "EXPENSE"]),
        gte(journalEntries.date, fromD), lte(journalEntries.date, toD),
      ))
      .groupBy(costCenters.id, costCenters.code, costCenters.nameAr);

    let list = rows.map((r) => {
      const revenue = Number(r.revenue ?? 0), expense = Number(r.expense ?? 0);
      const net = revenue - expense;
      return { code: r.code, name: r.name ?? t("غير محدّد"), revenue, expense, net, margin: revenue > 0 ? (net / revenue) * 100 : 0 };
    });
    if (search) list = list.filter((r) => r.code?.toLowerCase().includes(search) || r.name.toLowerCase().includes(search));
    list.sort((a, b) => b.net - a.net);

    const qs = new URLSearchParams({ from, to, ...(search ? { q: one(sp.q).trim() } : {}) }).toString();

    const tRev = list.reduce((s, r) => s + r.revenue, 0);
    const tExp = list.reduce((s, r) => s + r.expense, 0);
    const tNet = tRev - tExp;

    return (
      <ReportShell
        reportKey="cost-centers"
        icon="Target"
        title={t("الأرباح حسب مركز التكلفة")}
        subtitle={t("الإيراد والمصروف والصافي لكل مركز تكلفة")}
        query={qs}
        permissions={permissions}
        filtersRaw={<ItemSalesFilters from={from} to={to} q={search} />}
        kpis={[
          { label: "إجمالي الإيراد", value: fmt(tRev), tone: "profit" },
          { op: "−" },
          { label: "إجمالي المصروف", value: fmt(tExp), tone: "loss" },
          { op: "=" },
          { label: "صافي الربح", value: fmt(tNet), tone: tNet >= 0 ? "profit" : "loss" },
        ]}
      >
        {list.some((r) => r.revenue > 0 || r.expense > 0) && (
          <Card>
            <CardHeader>
              <CardTitle>{t("الإيراد مقابل المصروف حسب المركز")}</CardTitle>
              <CardDescription>{t("أبرز ٨ مراكز تكلفة (حسب الصافي).")}</CardDescription>
            </CardHeader>
            <CardContent>
              <GroupedBarChart
                data={list.slice(0, 8).map((r) => ({ label: r.name, revenue: r.revenue, expense: r.expense }))}
                series={[
                  { key: "revenue", name: "الإيراد", color: "#0f766e" },
                  { key: "expense", name: "المصروف", color: "#b45309" },
                ]}
              />
            </CardContent>
          </Card>
        )}

        <Card>
          <CardHeader>
            <CardTitle>{t("حسب مركز التكلفة")}</CardTitle>
            <CardDescription>{t("الفترة")} {from} {t("إلى")} {to} {t("— من القيود المرحّلة. «غير محدّد» = بنود بلا مركز تكلفة.")}</CardDescription>
          </CardHeader>
          <CardContent>
            {list.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{t("لا توجد حركة إيراد/مصروف في هذه الفترة.")}</div>
            ) : (
              <Table>
                <TableHeader><TableRow>
                  <TableHead className="text-start">{t("مركز التكلفة")}</TableHead>
                  <TableHead className="text-end">{t("الإيراد")}</TableHead>
                  <TableHead className="text-end">{t("المصروف")}</TableHead>
                  <TableHead className="text-end">{t("الصافي")}</TableHead>
                  <TableHead className="text-end">{t("الهامش")}</TableHead>
                </TableRow></TableHeader>
                <TableBody>
                  {list.map((r, i) => (
                    <TableRow key={r.code ?? i}>
                      <TableCell>{r.code && <span className="font-mono text-xs text-muted-foreground">{r.code} </span>}{t(r.name)}</TableCell>
                      <TableCell className="text-end tabular-nums text-emerald-700 dark:text-emerald-400">{fmt(r.revenue)}</TableCell>
                      <TableCell className="text-end tabular-nums text-destructive">{fmt(r.expense)}</TableCell>
                      <TableCell className={`text-end tabular-nums font-medium ${r.net >= 0 ? "text-emerald-700 dark:text-emerald-400" : "text-destructive"}`}>{fmt(r.net)}</TableCell>
                      <TableCell className="text-end tabular-nums">{r.revenue > 0 ? pct(r.margin) : "—"}</TableCell>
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
