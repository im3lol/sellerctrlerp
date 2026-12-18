import Link from "next/link";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, count, desc, eq, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { purchaseReturns, purchaseInvoices, purchaseReceipts, suppliers } from "@/db/schema";
import { ReturnRowActions } from "@/components/erp/return-row-actions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";

const money = (n: string | number | null) => Number(n ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const date = (d: Date) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });
const PER_PAGE = 10;

type SP = { [k: string]: string | string[] | undefined };
const one = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v) ?? "";

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  POSTED: { label: "مُرحّل", variant: "default" },
  CANCELLED: { label: "ملغى", variant: "destructive" },
};

export default async function PurchaseReturnsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const t = await getT();
  return loadErpPage("purchases.view", async ({ orgId, can }) => {
    const canReverse = can("purchases.confirm");
    const sp = await searchParams;
    const page = Math.max(1, parseInt(one(sp.page) || "1", 10) || 1);
    const where = eq(purchaseReturns.organizationId, orgId);
    const [[{ total }], [summary]] = await Promise.all([
      db.select({ total: count() }).from(purchaseReturns).where(where),
      db.select({
        value: sql<string>`coalesce(sum(${purchaseReturns.totalAmount}), 0)`,
        draft: sql<number>`count(*) filter (where ${purchaseReturns.status} = 'DRAFT')`,
      }).from(purchaseReturns).where(where),
    ]);
    const pages = Math.max(1, Math.ceil(Number(total) / PER_PAGE));
    const safePage = Math.min(page, pages);
    const qs = (p: number) => `?page=${p}`;

    const rows = await db.select({
        id: purchaseReturns.id,
        number: purchaseReturns.number,
        date: purchaseReturns.date,
        status: purchaseReturns.status,
        total: purchaseReturns.totalAmount,
        supplier: suppliers.nameAr,
        invoiceNumber: purchaseInvoices.number,
        receiptNumber: purchaseReceipts.number,
      })
        .from(purchaseReturns)
        .leftJoin(suppliers, eq(suppliers.id, purchaseReturns.supplierId))
        .leftJoin(purchaseInvoices, and(eq(purchaseInvoices.id, purchaseReturns.purchaseInvoiceId), eq(purchaseInvoices.organizationId, orgId)))
        .leftJoin(purchaseReceipts, and(eq(purchaseReceipts.id, purchaseReturns.purchaseReceiptId), eq(purchaseReceipts.organizationId, orgId)))
        .where(where)
        .orderBy(desc(purchaseReturns.date), desc(purchaseReturns.number))
        .limit(PER_PAGE)
        .offset((safePage - 1) * PER_PAGE);

    const totalValue = summary?.value ?? "0";
    const draftCount = Number(summary?.draft ?? 0);

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="Undo2" title={t("مرتجعات الشراء")} subtitle={fill(t("{0} مرتجع"), [total])} />

        <div className="grid gap-4 sm:grid-cols-2">
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("إجمالي قيمة المرتجعات")}</div><p className="mt-1 text-2xl font-bold tabular-nums">{money(totalValue)}</p></CardContent></Card>
          <Card><CardContent className="pt-6"><div className="text-sm text-muted-foreground">{t("غير مؤكّدة (مسودة)")}</div><p className="mt-1 text-2xl font-bold tabular-nums text-amber-700 dark:text-amber-400">{draftCount.toLocaleString("ar-EG-u-nu-latn")}</p></CardContent></Card>
        </div>

        <Card>
          <CardContent className="pt-6">
            {rows.length === 0 ? (
              <div className="rounded-xl border border-dashed py-12 text-center text-muted-foreground">{t("لا توجد نتائج مطابقة.")}</div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead className="text-start">{t("الرقم")}</TableHead>
                        <TableHead className="text-start">{t("التاريخ")}</TableHead>
                        <TableHead className="text-start">{t("المورد")}</TableHead>
                        <TableHead className="text-start">{t("المصدر")}</TableHead>
                        <TableHead className="text-start">{t("الحالة")}</TableHead>
                        <TableHead className="text-start">{t("الإجمالي")}</TableHead>
                        {canReverse && <TableHead className="text-start">{t("إجراءات")}</TableHead>}
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {rows.map((row) => {
                        const status = STATUS[row.status] ?? { label: row.status, variant: "secondary" as const };
                        const source = row.invoiceNumber
                          ? { number: row.invoiceNumber, href: `/purchases/invoices/${encodeURIComponent(row.invoiceNumber)}` }
                          : row.receiptNumber
                            ? { number: row.receiptNumber, href: `/purchases/receipts/${encodeURIComponent(row.receiptNumber)}` }
                            : null;
                        return (
                          <TableRow key={row.id}>
                            <TableCell><Link href={`/purchases/returns/${encodeURIComponent(row.number)}`} className="text-primary hover:underline">{row.number}</Link></TableCell>
                            <TableCell className="whitespace-nowrap">{date(row.date)}</TableCell>
                            <TableCell>{row.supplier ?? "—"}</TableCell>
                            <TableCell>{source ? <Link href={source.href} className="text-primary hover:underline">{source.number}</Link> : "—"}</TableCell>
                            <TableCell><Badge variant={status.variant}>{t(status.label)}</Badge></TableCell>
                            <TableCell className="tabular-nums">{money(row.total)}</TableCell>
                            {canReverse && <TableCell><ReturnRowActions returnId={row.id} type="purchase" status={row.status} canManage /></TableCell>}
                          </TableRow>
                        );
                      })}
                    </TableBody>
                  </Table>
                </div>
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
