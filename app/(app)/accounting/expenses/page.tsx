import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { aliasedTable, and, desc, eq, gte, ilike, lte, or, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { expenses, accounts } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/icon";
import { ErpPageHeader } from "@/components/erp/page-header";
import { FilterBar, filterFieldCls } from "@/components/erp/filter-bar";
import { Pagination } from "@/components/erp/pagination";
import { ExpensesTable } from "@/components/erp/expenses-table";

const PAGE_SIZE = 20;
const fmt = (v: string | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type SP = { q?: string; status?: string; from?: string; to?: string; page?: string };

export default async function ExpensesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("accounting.view", async ({ orgId, can }) => {
    const canManage = can("accounting.create");
    const sp = await searchParams;
    const q = (sp.q ?? "").trim();
    const status = sp.status ?? "";
    const from = sp.from ?? "";
    const to = sp.to ?? "";
    const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

    const cat = aliasedTable(accounts, "cat");
    const cash = aliasedTable(accounts, "cash");

    const conds = [eq(expenses.organizationId, orgId)];
    if (status) conds.push(eq(expenses.status, status));
    if (from) conds.push(gte(expenses.date, new Date(from)));
    if (to) conds.push(lte(expenses.date, new Date(`${to}T23:59:59`)));
    if (q) conds.push(or(ilike(expenses.number, `%${q}%`), ilike(expenses.payee, `%${q}%`), ilike(cat.nameAr, `%${q}%`), ilike(expenses.notes, `%${q}%`))!);
    const where = and(...conds);

    const base = db
      .select({
        id: expenses.id, number: expenses.number, date: expenses.date, amount: expenses.amount,
        status: expenses.status, payee: expenses.payee, category: cat.nameAr, paidFrom: cash.nameAr,
      })
      .from(expenses)
      .leftJoin(cat, eq(cat.id, expenses.expenseAccountId))
      .leftJoin(cash, eq(cash.id, expenses.cashAccountId));

    const [[{ count }], [sums], rows] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(expenses).leftJoin(cat, eq(cat.id, expenses.expenseAccountId)).where(where),
      db.select({
        posted: sql<string>`coalesce(sum(${expenses.amount}) filter (where ${expenses.status} = 'POSTED'), 0)`,
        draft: sql<string>`coalesce(sum(${expenses.amount}) filter (where ${expenses.status} = 'DRAFT'), 0)`,
      }).from(expenses).leftJoin(cat, eq(cat.id, expenses.expenseAccountId)).where(where),
      base.where(where).orderBy(desc(expenses.date), desc(expenses.number)).limit(PAGE_SIZE).offset((page - 1) * PAGE_SIZE),
    ]);
    const postedValue = Number(sums?.posted ?? 0);
    const draftValue = Number(sums?.draft ?? 0);

    const total = Number(count);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const hasFilters = !!(q || status || from || to);

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="Wallet"
          title={t("المصروفات")}
          subtitle={fill(t("{0} مصروف"), [total.toLocaleString("ar-EG-u-nu-latn")])}
          action={
            <div className="flex gap-2">
              <Button variant="outline" asChild><Link href="/accounting/expenses/recurring"><Icon name="Repeat" className="size-4" />{t("المتكررة")}</Link></Button>
              {/* The reader lives under purchases, so it shows only to someone who can open it. */}
              {canManage && can("purchases.view") && <Button variant="outline" asChild><Link href="/purchases/read-bill"><Icon name="Sparkles" className="size-4" />{t("اقرأ إيصال")}</Link></Button>}
              {canManage && <Button asChild><Link href="/accounting/expenses/new"><Icon name="Plus" className="size-4" />{t("مصروف جديد")}</Link></Button>}
            </div>
          }
        />

        <div className="grid gap-4 sm:grid-cols-2">
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("المصروفات المُرحّلة")}</div><p className="mt-1 text-2xl font-bold tabular-nums">{fmt(String(postedValue))}</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("مسودة (غير مُرحّلة)")}</div><p className={`mt-1 text-2xl font-bold tabular-nums ${draftValue > 0 ? "text-amber-700 dark:text-amber-400" : ""}`}>{fmt(String(draftValue))}</p></CardContent></Card>
        </div>

        <FilterBar active={hasFilters} clearHref="/accounting/expenses">
          <div className="space-y-2">
            <Label htmlFor="q">{t("بحث")}</Label>
            <Input id="q" name="q" defaultValue={q} placeholder={t("الرقم أو البند أو المستفيد أو الملاحظات")} className="min-w-56" />
          </div>
          <div className="space-y-2">
            <Label htmlFor="status">{t("الحالة")}</Label>
            <select id="status" name="status" defaultValue={status} className={`${filterFieldCls} min-w-32`}>
              <option value="">{t("الكل")}</option>
              <option value="POSTED">{t("مرحّل")}</option>
              <option value="DRAFT">{t("مسودة")}</option>
              <option value="CANCELLED">{t("ملغي")}</option>
            </select>
          </div>
          <div className="space-y-2">
            <Label htmlFor="from">{t("من")}</Label>
            <input id="from" name="from" type="date" defaultValue={from} className={filterFieldCls} />
          </div>
          <div className="space-y-2">
            <Label htmlFor="to">{t("إلى")}</Label>
            <input id="to" name="to" type="date" defaultValue={to} className={filterFieldCls} />
          </div>
        </FilterBar>

        <Card>
          <CardHeader>
            <CardTitle>{t("المصروفات التشغيلية")}</CardTitle>
            <CardDescription>{t("مصروفات عامة تُدفع من النقدية/البنك (Dr المصروف · Cr نقدية/بنك).")}</CardDescription>
          </CardHeader>
          <CardContent>
            {rows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">
                {hasFilters ? t("لا توجد مصروفات مطابقة للتصفية.") : t("لا توجد مصروفات بعد.")}
              </div>
            ) : (
              <>
                <ExpensesTable rows={rows} canPost={can("accounting.post")} canCreate={can("accounting.create")} total={total} filter={{ q, status, from, to }} />
                <Pagination page={page} pages={pages} total={total} unit={t("مصروف")} basePath="/accounting/expenses" params={{ q, status, from, to }} />
              </>
            )}
          </CardContent>
        </Card>
      </div>
    );
  });
}
