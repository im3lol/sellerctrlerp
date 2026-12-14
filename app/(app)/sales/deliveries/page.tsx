import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, asc, count, desc, eq, gte, ilike, inArray, lte, or, ne, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { deliveryNotes, customers, salesOrders, salesInvoices, salesReturns, salesReturnLines } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/icon";
import { ErpPageHeader } from "@/components/erp/page-header";
import { DeliveriesTable } from "@/components/erp/deliveries-table";
import { ShortageAdjustmentButton } from "@/components/erp/shortage-adjustment-button";
import { computeDeliveryShortages } from "@/lib/erp/delivery-shortages";
import { selectCls } from "@/lib/utils";

const PER_PAGE = 10;
const STATUS_OPTIONS: [string, string][] = [["DRAFT", "مسودة"], ["DELIVERED", "تم التسليم"], ["INVOICED", "مفوتر"], ["CANCELLED", "ملغي"]];

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function DeliveriesPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("sales.view", async ({ orgId, can }) => {
    const canManage = can("sales.create");
    const canConfirm = can("sales.confirm");
    const sp = await searchParams;
    const q = one(sp.q).trim();
    const fStatus = one(sp.status);
    const fCustomer = one(sp.customer);
    const from = one(sp.from);
    const to = one(sp.to);
    const page = Math.max(1, parseInt(one(sp.page) || "1", 10) || 1);

    const conds = [eq(deliveryNotes.organizationId, orgId)];
    if (q) conds.push(or(ilike(deliveryNotes.number, `%${q}%`), ilike(deliveryNotes.notes, `%${q}%`))!);
    // Cancelled notes are kept for the audit trail but stay out of the day-to-day list.
    if (fStatus) conds.push(eq(deliveryNotes.status, fStatus));
    else conds.push(ne(deliveryNotes.status, "CANCELLED"));
    if (fCustomer) conds.push(eq(deliveryNotes.customerId, fCustomer));
    if (from) conds.push(gte(deliveryNotes.date, new Date(from)));
    if (to) conds.push(lte(deliveryNotes.date, new Date(to + "T23:59:59")));
    const where = and(...conds);

    const [custList, [{ total }], statusRows] = await Promise.all([
      db.select({ id: customers.id, nameAr: customers.nameAr }).from(customers).where(eq(customers.organizationId, orgId)).orderBy(asc(customers.code)),
      db.select({ total: count() }).from(deliveryNotes).where(where),
      db.select({ status: deliveryNotes.status, c: count() }).from(deliveryNotes).where(where).groupBy(deliveryNotes.status),
    ]);
    const byStatus = new Map(statusRows.map((r) => [r.status, Number(r.c)]));
    // amber = delivered but not yet invoiced → still owed a bill.
    const statCards = STATUS_OPTIONS.filter(([k]) => k !== "CANCELLED").map(([k, label]) => ({ label, count: byStatus.get(k) ?? 0, tone: k === "DELIVERED" ? "text-amber-700 dark:text-amber-400" : k === "INVOICED" ? "text-emerald-700 dark:text-emerald-400" : "" }));

    // Stock coverage of the DRAFT deliveries (fail-safe — degrades to no card).
    let shortages: Awaited<ReturnType<typeof computeDeliveryShortages>> = { shortages: [], shortDeliveryIds: [] };
    try { shortages = await computeDeliveryShortages(orgId); } catch { /* keep empty */ }
    const canAdjust = can("inventory.create");
    const pages = Math.max(1, Math.ceil(Number(total) / PER_PAGE));
    const safePage = Math.min(page, pages);

    const tableRows = await db
      .select({
        id: deliveryNotes.id, number: deliveryNotes.number, date: deliveryNotes.date, status: deliveryNotes.status,
        customer: customers.nameAr, order: salesOrders.number, invoice: salesInvoices.number,
      })
      .from(deliveryNotes)
      .leftJoin(customers, eq(customers.id, deliveryNotes.customerId))
      .leftJoin(salesOrders, eq(salesOrders.id, deliveryNotes.salesOrderId))
      .leftJoin(salesInvoices, eq(salesInvoices.id, deliveryNotes.salesInvoiceId))
      .where(where)
      .orderBy(desc(deliveryNotes.date), desc(deliveryNotes.number))
      .limit(PER_PAGE)
      .offset((safePage - 1) * PER_PAGE);

    // Attach each delivery's returns (stock returns) as linked rows shown under it — quantity, not money.
    const dnIds = tableRows.map((r) => r.id);
    const retRows = dnIds.length
      ? await db.select({ id: salesReturns.id, number: salesReturns.number, date: salesReturns.date, status: salesReturns.status, dnId: salesReturns.deliveryNoteId })
          .from(salesReturns)
          .where(and(eq(salesReturns.organizationId, orgId), inArray(salesReturns.deliveryNoteId, dnIds)))
          .orderBy(desc(salesReturns.date), desc(salesReturns.number))
      : [];
    const retIds = retRows.map((r) => r.id);
    const qtyRows = retIds.length
      ? await db.select({ rid: salesReturnLines.salesReturnId, qty: sql<string>`coalesce(sum(${salesReturnLines.quantity}),0)` })
          .from(salesReturnLines).where(inArray(salesReturnLines.salesReturnId, retIds)).groupBy(salesReturnLines.salesReturnId)
      : [];
    const qtyByRet = new Map(qtyRows.map((r) => [r.rid, Number(r.qty)]));
    const retsByDn = new Map<string, { id: string; number: string; date: Date; qty: number; status: string }[]>();
    for (const r of retRows) {
      if (!r.dnId) continue;
      const list = retsByDn.get(r.dnId) ?? [];
      list.push({ id: r.id, number: r.number, date: r.date, qty: qtyByRet.get(r.id) ?? 0, status: r.status });
      retsByDn.set(r.dnId, list);
    }
    const rows = tableRows.map((r) => ({
      ...r,
      returned: (retsByDn.get(r.id) ?? []).some((x) => x.status === "POSTED"),
      returns: retsByDn.get(r.id) ?? [],
    }));

    const hasFilters = Boolean(q || fStatus || fCustomer || from || to);
    const qs = (p: number) => {
      const u = new URLSearchParams();
      if (q) u.set("q", q);
      if (fStatus) u.set("status", fStatus);
      if (fCustomer) u.set("customer", fCustomer);
      if (from) u.set("from", from);
      if (to) u.set("to", to);
      u.set("page", String(p));
      return `?${u.toString()}`;
    };

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="Truck"
          title={t("إذون الصرف")}
          subtitle={fill(t("{0} إذن"), [total])}
          action={canManage ? (
            <div className="flex flex-wrap gap-2">
              {canAdjust && shortages.shortages.length > 0 && <ShortageAdjustmentButton items={shortages.shortages.length} />}
              <Button asChild><Link href="/sales/deliveries/new"><Icon name="Plus" className="size-4" />{t("إذن صرف")}</Link></Button>
            </div>
          ) : undefined}
        />

        <div className={`grid gap-4 ${shortages.shortDeliveryIds.length > 0 ? "sm:grid-cols-2 lg:grid-cols-4" : "sm:grid-cols-3"}`}>
          {statCards.map((s) => (
            <Card key={s.label}><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t(s.label)}</div><p className={`mt-1 text-2xl font-bold tabular-nums ${s.tone}`}>{s.count.toLocaleString("ar-EG-u-nu-latn")}</p></CardContent></Card>
          ))}
          {shortages.shortDeliveryIds.length > 0 && (
            <Card className="border-destructive/40">
              <CardContent className="pt-6">
                <div className="text-sm text-muted-foreground">{t("ناقصة مخزون")}</div>
                <p className="mt-1 text-2xl font-bold tabular-nums text-destructive">{shortages.shortDeliveryIds.length.toLocaleString("ar-EG-u-nu-latn")}</p>
                <p className="mt-0.5 text-xs text-muted-foreground">{t("إذن مسودة كمياته غير مغطاة (")}{shortages.shortages.length.toLocaleString("ar-EG-u-nu-latn")} {t("صنف ناقص)")}</p>
              </CardContent>
            </Card>
          )}
        </div>

        <Card>
          <CardHeader>
            <CardTitle>{t("إذون الصرف")}</CardTitle>
            <CardDescription>{t("صرف البضاعة + تكلفة البضاعة المباعة تُرحّل عند التأكيد؛ الفاتورة تُرحّل الإيراد فقط. حدّد عدّة إذون لتأكيدها أو تحويلها لفواتير أو حذفها.")}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            <details open={hasFilters} className="rounded-lg border">
              <summary className="flex cursor-pointer select-none items-center gap-2 px-4 py-2 text-sm font-medium">
                <Icon name="ListFilter" className="size-4" /> {t("بحث وتصفية")}
              </summary>
              <form className="grid gap-3 p-4 pt-0 sm:grid-cols-5 items-end">
                <div className="space-y-1"><Label htmlFor="q">{t("بحث")}</Label><Input id="q" name="q" defaultValue={q} placeholder={t("الرقم أو الملاحظات")} /></div>
                <div className="space-y-1">
                  <Label htmlFor="status">{t("الحالة")}</Label>
                  <select id="status" name="status" defaultValue={fStatus} className={selectCls}>
                    <option value="">{t("الكل")}</option>
                    {STATUS_OPTIONS.map(([k, v]) => <option key={k} value={k}>{t(v)}</option>)}
                  </select>
                </div>
                <div className="space-y-1">
                  <Label htmlFor="customer">{t("العميل")}</Label>
                  <select id="customer" name="customer" defaultValue={fCustomer} className={selectCls}>
                    <option value="">{t("الكل")}</option>
                    {custList.map((c) => <option key={c.id} value={c.id}>{t(c.nameAr)}</option>)}
                  </select>
                </div>
                <div className="space-y-1"><Label htmlFor="from">{t("من تاريخ")}</Label><Input id="from" name="from" type="date" defaultValue={from} /></div>
                <div className="space-y-1"><Label htmlFor="to">{t("إلى تاريخ")}</Label><Input id="to" name="to" type="date" defaultValue={to} /></div>
                <div className="flex gap-2 sm:col-span-5">
                  <Button type="submit">{t("تطبيق")}</Button>
                  {hasFilters && <Button type="button" variant="outline" asChild><Link href="/sales/deliveries">{t("مسح")}</Link></Button>}
                </div>
              </form>
            </details>

            {tableRows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{hasFilters ? t("لا توجد نتائج مطابقة.") : t("لا توجد إذون صرف بعد — أنشئها من أمر بيع مؤكّد.")}</div>
            ) : (
              <>
                <DeliveriesTable rows={rows} canConfirm={canConfirm} canCreate={canManage} total={Number(total)} filter={{ q, status: fStatus, customer: fCustomer, from, to }} shortIds={shortages.shortDeliveryIds} />
                <div className="flex items-center justify-between text-sm text-muted-foreground">
                  <span>{t("صفحة")} {safePage} {t("من")} {pages}</span>
                  <div className="flex gap-2">
                    <Button variant="outline" size="sm" disabled={safePage <= 1} asChild={safePage > 1}>
                      {safePage > 1 ? <a href={qs(safePage - 1)}>{t("السابق")}</a> : <span>{t("السابق")}</span>}
                    </Button>
                    <Button variant="outline" size="sm" disabled={safePage >= pages} asChild={safePage < pages}>
                      {safePage < pages ? <a href={qs(safePage + 1)}>{t("التالي")}</a> : <span>{t("التالي")}</span>}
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
