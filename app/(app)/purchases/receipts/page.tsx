import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, asc, count, desc, eq, gte, ilike, inArray, lte, or, ne, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { purchaseReceipts, suppliers, purchaseOrders, purchaseInvoices, purchaseReturns, purchaseReturnLines } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Icon } from "@/components/icon";
import { ErpPageHeader } from "@/components/erp/page-header";
import { GoodsReceiptsTable } from "@/components/erp/goods-receipts-table";
import { selectCls } from "@/lib/utils";

const PER_PAGE = 10;
const STATUS_OPTIONS: [string, string][] = [["DRAFT", "مسودة"], ["RECEIVED", "تم الاستلام"], ["INVOICED", "مفوتر"], ["CANCELLED", "ملغي"]];

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

export default async function ReceiptsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("purchases.view", async ({ orgId, can }) => {
    const canManage = can("purchases.create");
    const canConfirm = can("purchases.receive");
    const canReceive = can("purchases.receive");
    const sp = await searchParams;
    const q = one(sp.q).trim();
    const fStatus = one(sp.status);
    const fSupplier = one(sp.supplier);
    const from = one(sp.from);
    const to = one(sp.to);
    const page = Math.max(1, parseInt(one(sp.page) || "1", 10) || 1);

    const conds = [eq(purchaseReceipts.organizationId, orgId)];
    if (q) conds.push(or(ilike(purchaseReceipts.number, `%${q}%`), ilike(purchaseReceipts.notes, `%${q}%`))!);
    // Cancelled receipts are kept for the audit trail but stay out of the day-to-day
    // list — pick «ملغي» in the filter to see them.
    if (fStatus) conds.push(eq(purchaseReceipts.status, fStatus));
    else conds.push(ne(purchaseReceipts.status, "CANCELLED"));
    if (fSupplier) conds.push(eq(purchaseReceipts.supplierId, fSupplier));
    if (from) conds.push(gte(purchaseReceipts.date, new Date(from)));
    if (to) conds.push(lte(purchaseReceipts.date, new Date(to + "T23:59:59")));
    const where = and(...conds);

    const [supList, [{ total }], statusRows] = await Promise.all([
      db.select({ id: suppliers.id, nameAr: suppliers.nameAr }).from(suppliers).where(eq(suppliers.organizationId, orgId)).orderBy(asc(suppliers.code)),
      db.select({ total: count() }).from(purchaseReceipts).where(where),
      db.select({ status: purchaseReceipts.status, c: count() }).from(purchaseReceipts).where(where).groupBy(purchaseReceipts.status),
    ]);
    const byStatus = new Map(statusRows.map((r) => [r.status, Number(r.c)]));
    // amber = received but not yet invoiced → an unbilled goods-received liability.
    // CANCELLED is filter-only (hidden by default), so it gets no stat card.
    const statCards = STATUS_OPTIONS.filter(([k]) => k !== "CANCELLED")
      .map(([k, label]) => ({ label, count: byStatus.get(k) ?? 0, tone: k === "RECEIVED" ? "text-amber-700 dark:text-amber-400" : k === "INVOICED" ? "text-emerald-700 dark:text-emerald-400" : "" }));
    const pages = Math.max(1, Math.ceil(Number(total) / PER_PAGE));
    const safePage = Math.min(page, pages);

    const tableRows = await db
      .select({
        id: purchaseReceipts.id, number: purchaseReceipts.number, date: purchaseReceipts.date, status: purchaseReceipts.status,
        supplier: suppliers.nameAr, order: purchaseOrders.number, invoice: purchaseInvoices.number,
      })
      .from(purchaseReceipts)
      .leftJoin(suppliers, eq(suppliers.id, purchaseReceipts.supplierId))
      .leftJoin(purchaseOrders, eq(purchaseOrders.id, purchaseReceipts.purchaseOrderId))
      .leftJoin(purchaseInvoices, eq(purchaseInvoices.id, purchaseReceipts.purchaseInvoiceId))
      .where(where)
      .orderBy(desc(purchaseReceipts.date), desc(purchaseReceipts.number))
      .limit(PER_PAGE)
      .offset((safePage - 1) * PER_PAGE);

    // Attach each receipt's returns (stock returns) as linked rows shown under it — quantity, not money.
    const grnIds = tableRows.map((r) => r.id);
    const retRows = grnIds.length
      ? await db.select({ id: purchaseReturns.id, number: purchaseReturns.number, date: purchaseReturns.date, status: purchaseReturns.status, grnId: purchaseReturns.purchaseReceiptId })
          .from(purchaseReturns)
          .where(and(eq(purchaseReturns.organizationId, orgId), inArray(purchaseReturns.purchaseReceiptId, grnIds)))
          .orderBy(desc(purchaseReturns.date), desc(purchaseReturns.number))
      : [];
    const retIds = retRows.map((r) => r.id);
    const qtyRows = retIds.length
      ? await db.select({ rid: purchaseReturnLines.purchaseReturnId, qty: sql<string>`coalesce(sum(${purchaseReturnLines.quantity}),0)` })
          .from(purchaseReturnLines).where(inArray(purchaseReturnLines.purchaseReturnId, retIds))
          .groupBy(purchaseReturnLines.purchaseReturnId)
      : [];
    const qtyByRet = new Map(qtyRows.map((r) => [r.rid, Number(r.qty)]));
    const retsByGrn = new Map<string, { id: string; number: string; date: Date; qty: number; status: string }[]>();
    for (const r of retRows) {
      if (!r.grnId) continue;
      const list = retsByGrn.get(r.grnId) ?? [];
      list.push({ id: r.id, number: r.number, date: r.date, qty: qtyByRet.get(r.id) ?? 0, status: r.status });
      retsByGrn.set(r.grnId, list);
    }
    const rows = tableRows.map((r) => ({
      ...r,
      returned: (retsByGrn.get(r.id) ?? []).some((x) => x.status === "POSTED"),
      returns: retsByGrn.get(r.id) ?? [],
    }));

    const hasFilters = Boolean(q || fStatus || fSupplier || from || to);
    const qs = (p: number) => {
      const u = new URLSearchParams();
      if (q) u.set("q", q);
      if (fStatus) u.set("status", fStatus);
      if (fSupplier) u.set("supplier", fSupplier);
      if (from) u.set("from", from);
      if (to) u.set("to", to);
      u.set("page", String(p));
      return `?${u.toString()}`;
    };

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="PackageCheck"
          title={t("إذون الاستلام")}
          subtitle={fill(t("{0} إذن"), [total])}
          action={canReceive ? (
            <Button asChild><Link href="/purchases/receipts/new"><Icon name="Plus" className="size-4" />{t("إذن استلام")}</Link></Button>
          ) : undefined}
        />

        <div className="grid gap-4 sm:grid-cols-3">
          {statCards.map((s) => (
            <Card key={s.label}><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t(s.label)}</div><p className={`mt-1 text-2xl font-bold tabular-nums ${s.tone}`}>{s.count.toLocaleString("ar-EG-u-nu-latn")}</p></CardContent></Card>
          ))}
        </div>

        <Card>
          <CardHeader>
            <CardTitle>{t("إذون استلام البضاعة")}</CardTitle>
            <CardDescription>{t("إدخال البضاعة للمخزون يُرحّل عند الاستلام (مدين المخزون / دائن بضاعة لم تُفوتر)؛ الفاتورة تُسوّي الحساب مع المورد. حدّد عدّة إذون لتحويلها إلى فواتير دفعةً واحدة.")}</CardDescription>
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
                  <Label htmlFor="supplier">{t("المورد")}</Label>
                  <select id="supplier" name="supplier" defaultValue={fSupplier} className={selectCls}>
                    <option value="">{t("الكل")}</option>
                    {supList.map((s) => <option key={s.id} value={s.id}>{t(s.nameAr)}</option>)}
                  </select>
                </div>
                <div className="space-y-1"><Label htmlFor="from">{t("من تاريخ")}</Label><Input id="from" name="from" type="date" defaultValue={from} /></div>
                <div className="space-y-1"><Label htmlFor="to">{t("إلى تاريخ")}</Label><Input id="to" name="to" type="date" defaultValue={to} /></div>
                <div className="flex gap-2 sm:col-span-5">
                  <Button type="submit">{t("تطبيق")}</Button>
                  {hasFilters && <Button type="button" variant="outline" asChild><Link href="/purchases/receipts">{t("مسح")}</Link></Button>}
                </div>
              </form>
            </details>

            {tableRows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{hasFilters ? t("لا توجد نتائج مطابقة.") : t("لا توجد إذون استلام بعد — أنشئها من أمر شراء مؤكّد.")}</div>
            ) : (
              <>
                <GoodsReceiptsTable rows={rows} canConfirm={canConfirm} canCreate={canManage} />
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
