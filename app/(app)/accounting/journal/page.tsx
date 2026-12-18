import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, desc, eq, gte, ilike, isNotNull, lte, or, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { journalEntries, journalEntryLines } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/icon";
import { ErpPageHeader } from "@/components/erp/page-header";
import { JournalTable } from "@/components/erp/journal-table";
import { selectCls } from "@/lib/utils";

const PAGE_SIZE = 20;
const SOURCE: Record<string, string> = {
  MANUAL: "قيد يدوي",
  SALES_INVOICE: "فاتورة بيع",
  PURCHASE_INVOICE: "فاتورة شراء",
  RECEIPT_VOUCHER: "سند قبض",
  PAYMENT_VOUCHER: "سند صرف",
  SALES_RETURN: "مرتجع مبيعات",
  PURCHASE_RETURN: "مرتجع مشتريات",
  REVERSAL: "قيد عكسي",
  STOCK_ADJUSTMENT: "تسوية مخزون",
  GOODS_RECEIPT: "استلام بضاعة",
  DELIVERY_COGS: "ت.ب.م تسليم",
  OPENING_BALANCE: "رصيد افتتاحي",
};
const SOURCE_FILTER = ["MANUAL", "SALES_INVOICE", "PURCHASE_INVOICE", "RECEIPT_VOUCHER", "PAYMENT_VOUCHER", "SALES_RETURN", "PURCHASE_RETURN", "REVERSAL", "STOCK_ADJUSTMENT"];

const num = (n: number) => n.toLocaleString("ar-EG-u-nu-latn");
const money = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

type SP = { q?: string; status?: string; source?: string; from?: string; to?: string; page?: string };

export default async function JournalPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("accounting.view", async ({ orgId, can }) => {
    const sp = await searchParams;
    const q = (sp.q ?? "").trim();
    const status = sp.status ?? "";
    const source = sp.source ?? "";
    const from = sp.from ?? "";
    const to = sp.to ?? "";
    const page = Math.max(1, parseInt(sp.page ?? "1", 10) || 1);

    const conds = [eq(journalEntries.organizationId, orgId)];
    // "معكوس" is not a status any more — a reversed entry stays POSTED and is marked by
    // `reversedById` (see reverseEntry), so filter on that instead.
    if (status === "REVERSED") conds.push(isNotNull(journalEntries.reversedById));
    else if (status) conds.push(eq(journalEntries.status, status));
    if (source) conds.push(eq(journalEntries.sourceType, source));
    if (from) conds.push(gte(journalEntries.date, new Date(from)));
    if (to) conds.push(lte(journalEntries.date, new Date(`${to}T23:59:59`)));
    if (q) {
      const like = `%${q}%`;
      conds.push(or(ilike(journalEntries.number, like), ilike(journalEntries.description, like))!);
    }
    const where = and(...conds);

    const [[{ count }], [sum], rows] = await Promise.all([
      db.select({ count: sql<number>`count(*)` }).from(journalEntries).where(where),
      // Filter-aware: posted value (Σ debit) + posted/draft entry counts.
      db.select({
        postedValue: sql<string>`coalesce(sum(${journalEntryLines.debit}) filter (where ${journalEntries.status} = 'POSTED'), 0)`,
        postedCount: sql<number>`count(distinct ${journalEntries.id}) filter (where ${journalEntries.status} = 'POSTED')`,
        draftCount: sql<number>`count(distinct ${journalEntries.id}) filter (where ${journalEntries.status} = 'DRAFT')`,
      }).from(journalEntries).leftJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id)).where(where),
      db
        .select({
          id: journalEntries.id,
          number: journalEntries.number,
          date: journalEntries.date,
          description: journalEntries.description,
          status: journalEntries.status,
          sourceType: journalEntries.sourceType,
          reversed: sql<boolean>`${journalEntries.reversedById} is not null`,
          total: sql<string>`coalesce(sum(${journalEntryLines.debit}), 0)`,
        })
        .from(journalEntries)
        .leftJoin(journalEntryLines, eq(journalEntryLines.journalEntryId, journalEntries.id))
        .where(where)
        .groupBy(journalEntries.id)
        .orderBy(desc(journalEntries.date), desc(journalEntries.number))
        .limit(PAGE_SIZE)
        .offset((page - 1) * PAGE_SIZE),
    ]);

    const total = Number(count);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const hasFilters = !!(q || status || source || from || to);

    const pageHref = (p: number) => {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (status) params.set("status", status);
      if (source) params.set("source", source);
      if (from) params.set("from", from);
      if (to) params.set("to", to);
      params.set("page", String(p));
      return `/accounting/journal?${params.toString()}`;
    };

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="BookText"
          title={t("القيود اليومية")}
          subtitle={fill(t("{0} قيد"), [num(total)])}
          action={
            <div className="flex gap-2">
              {total > 0 && (
                <Button asChild variant="outline">
                  <a href={`/api/erp/accounting/journal/export?${new URLSearchParams({ q, status, source, from, to }).toString()}`}><Icon name="Download" className="size-4" />Excel</a>
                </Button>
              )}
              {can("accounting.create") && (
                <Button asChild>
                  <Link href="/accounting/journal/new"><Icon name="Plus" className="size-4" />{t("قيد جديد")}</Link>
                </Button>
              )}
            </div>
          }
        />

        <div className="grid gap-4 sm:grid-cols-3">
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("إجمالي القيمة المُرحّلة")}</div><p className="mt-1 text-2xl font-bold tabular-nums">{money(Number(sum?.postedValue ?? 0))}</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("قيود مُرحّلة")}</div><p className="mt-1 text-2xl font-bold tabular-nums text-emerald-700 dark:text-emerald-400">{num(Number(sum?.postedCount ?? 0))}</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("مسودة (غير مُرحّلة)")}</div><p className={`mt-1 text-2xl font-bold tabular-nums ${Number(sum?.draftCount ?? 0) > 0 ? "text-amber-700 dark:text-amber-400" : ""}`}>{num(Number(sum?.draftCount ?? 0))}</p></CardContent></Card>
        </div>

        <Card>
          <details open={hasFilters} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-2 p-6 [&::-webkit-details-marker]:hidden">
              <div className="flex items-center gap-2">
                <Icon name="ListFilter" className="size-4 text-muted-foreground" />
                <span className="font-semibold">{t("تصفية")}</span>
                {hasFilters && <Badge variant="secondary">{t("مُفعّلة")}</Badge>}
              </div>
              <Icon name="ChevronDown" className="size-4 text-muted-foreground transition-transform group-open:rotate-180" />
            </summary>
            <div className="px-6 pb-6">
              <form className="flex flex-wrap items-end gap-3">
              <div className="space-y-2">
                <Label htmlFor="q">{t("بحث")}</Label>
                <Input id="q" name="q" defaultValue={q} placeholder={t("رقم القيد أو البيان")} className="min-w-56" />
              </div>
              <div className="space-y-2">
                <Label htmlFor="status">{t("الحالة")}</Label>
                <select id="status" name="status" defaultValue={status} className={`${selectCls} min-w-32`}>
                  <option value="">{t("الكل")}</option>
                  <option value="POSTED">{t("مرحّل")}</option>
                  <option value="DRAFT">{t("مسودة")}</option>
                  <option value="REVERSED">{t("معكوس")}</option>
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="source">{t("المصدر")}</Label>
                <select id="source" name="source" defaultValue={source} className={`${selectCls} min-w-40`}>
                  <option value="">{t("الكل")}</option>
                  {SOURCE_FILTER.map((s) => <option key={s} value={s}>{t(SOURCE[s] ?? s)}</option>)}
                </select>
              </div>
              <div className="space-y-2">
                <Label htmlFor="from">{t("من")}</Label>
                <input id="from" name="from" type="date" defaultValue={from} className={selectCls} />
              </div>
              <div className="space-y-2">
                <Label htmlFor="to">{t("إلى")}</Label>
                <input id="to" name="to" type="date" defaultValue={to} className={selectCls} />
              </div>
              <Button type="submit"><Icon name="Search" className="size-4" />{t("تصفية")}</Button>
              {hasFilters && (
                <Button asChild variant="ghost"><Link href="/accounting/journal">{t("مسح")}</Link></Button>
              )}
              </form>
            </div>
          </details>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("دفتر اليومية")}</CardTitle>
            <CardDescription>{t("القيود المحاسبية للمؤسسة النشطة (تشمل المُرحّلة تلقائياً من المستندات).")}</CardDescription>
          </CardHeader>
          <CardContent>
            {rows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">
                {hasFilters ? t("لا توجد قيود مطابقة للتصفية.") : t("لا توجد قيود بعد.")}
              </div>
            ) : (
              <>
                <JournalTable rows={rows} canPost={can("accounting.post")} canCreate={can("accounting.create")} canReverse={can("accounting.reverse")} total={total} filter={{ q, status, source, from, to }} />

                <div className="mt-4 flex items-center justify-between text-sm text-muted-foreground">
                  <span>{t("صفحة")} {num(page)} {t("من")} {num(pages)} · {num(total)} {t("قيد")}</span>
                  <div className="flex gap-2">
                    <Button asChild variant="outline" size="sm" disabled={page <= 1} className={page <= 1 ? "pointer-events-none opacity-50" : ""}>
                      <Link href={pageHref(page - 1)}><Icon name="ChevronRight" className="size-4" />{t("السابق")}</Link>
                    </Button>
                    <Button asChild variant="outline" size="sm" disabled={page >= pages} className={page >= pages ? "pointer-events-none opacity-50" : ""}>
                      <Link href={pageHref(page + 1)}>{t("التالي")}<Icon name="ChevronLeft" className="size-4" /></Link>
                    </Button>
                  </div>
                </div>
              </>
            )}
          </CardContent>
        </Card>
      </div>
    );
  });
}
