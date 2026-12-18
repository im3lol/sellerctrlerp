import { and, desc, eq, sql } from "drizzle-orm";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { accounts, investors, investments } from "@/db/schema";
import { Card, CardContent } from "@/components/ui/card";
import { ErpPageHeader } from "@/components/erp/page-header";
import { InvestorTxnCancel } from "@/components/erp/investor-txn-cancel";
import { InvestorTxnForm } from "@/components/erp/investor-txn-form";

const money = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dt = (d: Date | string) => new Date(d).toISOString().slice(0, 10);

export default async function InvestmentsPage() {
  const t = await getT();
  return loadErpPage("investors.view", async ({ orgId, can }) => {
    const [rows, people, cash] = await Promise.all([
      db.select({
        id: investments.id, date: investments.date, amount: investments.amount, status: investments.status,
        notes: investments.notes, investor: investors.fullName,
        account: sql<string>`(SELECT code || ' — ' || name_ar FROM accounts WHERE id = ${investments.accountId})`,
      }).from(investments)
        .innerJoin(investors, eq(investors.id, investments.investorId))
        .where(eq(investments.organizationId, orgId))
        .orderBy(desc(investments.date)),
      db.select({ id: investors.id, code: investors.code, name: investors.fullName }).from(investors)
        .where(and(eq(investors.organizationId, orgId), eq(investors.status, "active"))),
      db.select({ id: accounts.id, code: accounts.code, name: accounts.nameAr }).from(accounts)
        .where(and(eq(accounts.organizationId, orgId), eq(accounts.isLeaf, true), eq(accounts.type, "ASSET"),
          sql`(${accounts.code} LIKE '1101%' OR ${accounts.code} LIKE '1102%')`)),
    ]);

    const total = rows.filter((r) => r.status !== "CANCELLED").reduce((s, r) => s + Number(r.amount), 0);

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="PiggyBank" title={t("مساهمات رأس المال")} subtitle={fill(t("{0} مساهمة — إجمالي {1}"), [rows.length, money(total)])} backHref="/investors"
          action={can("accounting.post") ? (
            <InvestorTxnForm kind="investment"
              investors={people.map((p) => ({ id: p.id, label: `${p.code} — ${p.name}` }))}
              cashAccounts={cash.map((c) => ({ id: c.id, label: `${c.code} — ${c.name}` }))} />
          ) : undefined}
        />

        <Card>
          <CardContent className="p-0">
            {rows.length === 0 ? (
              <p className="py-12 text-center text-sm text-muted-foreground">{t("لا توجد مساهمات بعد.")}</p>
            ) : (
              <table className="w-full text-sm">
                <thead className="border-b bg-muted/40 text-start">
                  <tr>
                    <th className="p-3 font-medium">{t("التاريخ")}</th>
                    <th className="p-3 font-medium">{t("المستثمر")}</th>
                    <th className="p-3 font-medium">{t("استُلم في")}</th>
                    <th className="p-3 font-medium">{t("ملاحظات")}</th>
                    <th className="p-3 text-left font-medium">{t("المبلغ")}</th>
                    {can("accounting.post") && <th className="p-3" />}
                  </tr>
                </thead>
                <tbody>
                  {rows.map((r) => (
                    <tr key={r.id} className={`border-b last:border-0 ${r.status === "CANCELLED" ? "text-muted-foreground line-through" : ""}`}>
                      <td className="p-3 tabular-nums text-muted-foreground">{dt(r.date)}</td>
                      <td className="p-3">{r.investor}{r.status === "CANCELLED" && <span className="ms-2 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{t("ملغي")}</span>}</td>
                      <td className="p-3 text-muted-foreground">{r.account ?? "—"}</td>
                      <td className="p-3 text-muted-foreground">{r.notes ?? "—"}</td>
                      <td className="p-3 text-left font-semibold tabular-nums">{money(Number(r.amount))}</td>
                      {can("accounting.post") && <td className="p-3">{r.status !== "CANCELLED" && <InvestorTxnCancel id={r.id} kind="investment" />}</td>}
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </CardContent>
        </Card>
      </div>
    );
  });
}
