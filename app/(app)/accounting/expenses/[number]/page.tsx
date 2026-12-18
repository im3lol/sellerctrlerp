import Link from "next/link";
import { notFound } from "next/navigation";
import { alias } from "drizzle-orm/pg-core";
import { and, eq } from "drizzle-orm";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { accounts, expenses, journalEntries, projects } from "@/db/schema";
import { ErpPageHeader } from "@/components/erp/page-header";
import { ExpenseRowActions } from "@/components/erp/expense-row-actions";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { docNumberParam } from "@/lib/erp/doc-route";
import { formatErpDate } from "@/lib/erp/dates";

const cash = alias(accounts, "cash_account");

/** Read-only view of one expense — the list links here, posted or not. */
export default async function ExpensePage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = (await params).number;
  return loadErpPage("accounting.view", async ({ orgId, can }) => {
    const number = await docNumberParam(raw, orgId, expenses,
      { id: expenses.id, number: expenses.number, organizationId: expenses.organizationId }, "/accounting/expenses");
    const [e] = await db.select({
      id: expenses.id, number: expenses.number, date: expenses.date, status: expenses.status,
      amount: expenses.amount, method: expenses.paymentMethod, payee: expenses.payee,
      reference: expenses.reference, notes: expenses.notes,
      category: accounts.nameAr, categoryCode: accounts.code,
      paidFrom: cash.nameAr, paidFromCode: cash.code, project: projects.nameAr,
    }).from(expenses)
      .leftJoin(accounts, eq(accounts.id, expenses.expenseAccountId))
      .leftJoin(cash, eq(cash.id, expenses.cashAccountId))
      .leftJoin(projects, eq(projects.id, expenses.projectId))
      .where(and(eq(expenses.number, number), eq(expenses.organizationId, orgId))).limit(1);
    if (!e) notFound();

    const [je] = await db.select({ number: journalEntries.number }).from(journalEntries)
      .where(and(eq(journalEntries.organizationId, orgId), eq(journalEntries.sourceType, "EXPENSE"), eq(journalEntries.sourceId, e.id)))
      .limit(1);

    const posted = e.status === "POSTED";
    const field = (label: string, value: React.ReactNode) => (
      <div><div className="text-xs text-muted-foreground">{t(label)}</div><div className="font-medium">{value ?? "—"}</div></div>
    );

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="Wallet" title={`${t("مصروف")} ${e.number}`} backHref="/accounting/expenses"
          subtitle={posted ? t("مرحّل") : e.status === "CANCELLED" ? t("ملغي") : t("مسودة")} />
        <Card>
          <CardContent className="grid gap-4 pt-6 sm:grid-cols-2 lg:grid-cols-3">
            {field("الحالة", <Badge variant={posted ? "default" : e.status === "CANCELLED" ? "destructive" : "secondary"}>{posted ? t("مرحّل") : e.status === "CANCELLED" ? t("ملغي") : t("مسودة")}</Badge>)}
            {field("التاريخ", formatErpDate(e.date, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" }))}
            {field("المبلغ", Number(e.amount ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 }))}
            {field("البند", e.category ? `${e.categoryCode} — ${t(e.category)}` : null)}
            {field("الدفع من", e.paidFrom ? `${e.paidFromCode} — ${t(e.paidFrom)}` : null)}
            {field("المستفيد", e.payee)}
            {field("المرجع", e.reference)}
            {field("المشروع", e.project ? t(e.project) : null)}
            {field("القيد", je
              ? <Link href={`/accounting/journal/${encodeURIComponent(je.number)}`} className="font-mono text-primary hover:underline" dir="ltr">{je.number}</Link>
              : null)}
            {e.notes && <div className="sm:col-span-2 lg:col-span-3">{field("ملاحظات", e.notes)}</div>}
          </CardContent>
        </Card>
        {e.status !== "CANCELLED" && <ExpenseRowActions id={e.id} number={e.number} status={e.status} canManage={can("accounting.create")} canCancel={can("accounting.post")} afterDelete="/accounting/expenses" />}
      </div>
    );
  });
}
