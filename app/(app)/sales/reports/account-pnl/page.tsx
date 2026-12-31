import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { accountPnl, listManualExpenses, pnlAccounts } from "@/lib/erp/account-pnl/pnl";
import { cairoDay } from "@/lib/erp/account-pnl/cairo-day";
import { PNL_METRICS, type PnlMetric } from "@/lib/erp/account-pnl/pnl-core";
import { ErpPageHeader } from "@/components/erp/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ManualExpenseDelete, ManualExpenseForm } from "@/components/erp/manual-expense-form";

const money = (v: number) => v.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const int = (v: number) => v.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 0 });
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const COUNTS: PnlMetric[] = ["unitsSold", "ordersMissingCost"];
const BOLD: PnlMetric[] = ["netSales", "grossProfit", "totalExpenses", "netProfit"];

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

/**
 * One P&L per sales platform, by Cairo days. Cost is what the stock ledger posted when the goods
 * left (the average of that moment), so it never restates; an order not out of stock yet is counted
 * as «تكلفتها ناقصة», not as profit. Manual expenses with no platform are split equally.
 */
export default async function AccountPnlPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("reports.view", async ({ orgId, can }) => {
    const sp = await searchParams;
    const today = cairoDay(new Date());
    const from = DAY.test(one(sp.from)) ? one(sp.from) : `${today.slice(0, 8)}01`;
    const to = DAY.test(one(sp.to)) && one(sp.to) >= from ? one(sp.to) : today >= from ? today : from;

    const accounts = await pnlAccounts(orgId);
    const header = (
      <ErpPageHeader icon="Wallet" title={t("أرباح المنصات")} backHref="/sales/reports/profitability"
        subtitle={t("حساب أرباح لكل منصة — بيوم القاهرة، والتكلفة بمتوسطها وقت خروج البضاعة")} />
    );
    if (accounts.length === 0) {
      return (
        <div className="space-y-6">
          {header}
          <Card><CardContent className="p-6 text-center text-muted-foreground">{t("مفيش منصات بيع مفعّلة في الشركة دي")}</CardContent></Card>
        </div>
      );
    }

    const [pnl, expenses] = await Promise.all([
      accountPnl(orgId, accounts, from, to),
      listManualExpenses(orgId, from, to),
    ]);
    const labels: Record<PnlMetric, string> = {
      grossSales: t("إجمالي المبيعات"),
      refunds: t("المرتجعات (استرداد)"),
      reimbursementSales: t("تعويضات المنصة"),
      netSales: t("صافي المبيعات"),
      ordersCost: t("تكلفة الأوردرات"),
      reimbursementCost: t("تكلفة الوحدات المعوَّضة"),
      netCost: t("صافي التكلفة"),
      grossProfit: t("مجمل الربح"),
      amazonFees: t("رسوم المنصة"),
      ads: t("الإعلانات"),
      storage: t("التخزين"),
      subscription: t("الاشتراك"),
      manualExpenses: t("مصاريف يدوية"),
      totalExpenses: t("إجمالي المصاريف"),
      netProfit: t("صافي الربح"),
      unitsSold: t("الوحدات المباعة"),
      ordersMissingCost: t("أوردرات تكلفتها ناقصة"),
    };
    const showUnclassified = PNL_METRICS.some((m) => pnl[m].unclassified !== 0);
    const canEdit = can("accounting.create");
    const nameOf = (code: string | null) => (code ? t(accounts.find((a) => a.code === code)?.name ?? code) : t("مقسوم بالتساوي"));

    return (
      <div className="space-y-6">
        {header}

        <form method="GET" className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("من")}</span>
            <Input type="date" name="from" defaultValue={from} />
          </label>
          <label className="space-y-1 text-sm">
            <span className="text-muted-foreground">{t("إلى")}</span>
            <Input type="date" name="to" defaultValue={to} />
          </label>
          <Button type="submit">{t("عرض")}</Button>
        </form>

        {pnl.ordersMissingCost.total > 0 && (
          <p role="status" className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-sm text-amber-800 dark:text-amber-300">
            {fill(t("{0} أوردر تكلفتها ناقصة (البضاعة لسه ماخرجتش من المخزون كلها، أو تكلفتها صفر) — الربح هيتغير لما تتسجل."), [int(pnl.ordersMissingCost.total)])}
          </p>
        )}

        <Card>
          <CardHeader>
            <CardTitle>{t("أرباح المنصات")}</CardTitle>
            <CardDescription dir="ltr" className="text-start">{from} → {to}</CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-start">{t("البند")}</TableHead>
                  {accounts.map((a) => <TableHead key={a.code} className="text-end">{t(a.name)}</TableHead>)}
                  {showUnclassified && <TableHead className="text-end">{t("غير مصنّف")}</TableHead>}
                  {accounts.length > 1 && <TableHead className="text-end">{t("الإجمالي")}</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {PNL_METRICS.map((m) => {
                  const cell = pnl[m];
                  const f = COUNTS.includes(m) ? int : money;
                  const tone = m === "netProfit" ? (cell.total < 0 ? "text-destructive" : "text-emerald-700 dark:text-emerald-400")
                    : m === "ordersMissingCost" && cell.total > 0 ? "text-amber-700 dark:text-amber-400" : "";
                  return (
                    <TableRow key={m} className={`${BOLD.includes(m) ? "font-semibold" : ""} ${tone}`}>
                      <TableCell>{labels[m]}</TableCell>
                      {accounts.map((a) => <TableCell key={a.code} className="text-end tabular-nums">{f(cell.byAccount[a.code] ?? 0)}</TableCell>)}
                      {showUnclassified && <TableCell className="text-end tabular-nums">{f(cell.unclassified)}</TableCell>}
                      {accounts.length > 1 && <TableCell className="text-end tabular-nums">{f(cell.total)}</TableCell>}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("مصاريف يدوية")}</CardTitle>
            <CardDescription>{t("مصاريف مش بتيجي من المنصة — إعلانات برّه، مرتبات، تغليف… المصروف من غير منصة بيتقسم بالتساوي على المنصات.")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {canEdit && <ManualExpenseForm accounts={accounts} />}
            {expenses.length === 0 ? (
              <p className="text-sm text-muted-foreground">{t("مفيش مصاريف يدوية في الفترة دي")}</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-start">{t("التاريخ")}</TableHead>
                    <TableHead className="text-start">{t("المنصة")}</TableHead>
                    <TableHead className="text-start">{t("الوصف")}</TableHead>
                    <TableHead className="text-end">{t("المبلغ")}</TableHead>
                    {canEdit && <TableHead />}
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {expenses.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell className="tabular-nums" dir="ltr">{e.date}</TableCell>
                      <TableCell>{nameOf(e.channel)}</TableCell>
                      <TableCell>{e.description || "—"}</TableCell>
                      <TableCell className="text-end tabular-nums">{money(e.amount)}</TableCell>
                      {canEdit && <TableCell className="text-end"><ManualExpenseDelete id={e.id} /></TableCell>}
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </CardContent>
        </Card>
      </div>
    );
  });
}
