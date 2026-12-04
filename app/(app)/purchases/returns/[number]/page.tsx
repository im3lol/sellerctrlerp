import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, eq } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { purchaseReturns, purchaseReturnLines, suppliers, items, purchaseInvoices, purchaseReceipts, journalEntries } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { ReturnDetailActions } from "@/components/erp/return-detail-actions";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";
import { Field, LinkedDocsCard, UUID_RE, type DocLink } from "@/components/erp/document-detail";
import { DocChatter } from "@/components/erp/doc-chatter";
import { getDocumentAudit } from "@/lib/erp/audit";

const fmt = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  POSTED: { label: "مرتجع مُرحّل", variant: "destructive" },
  CANCELLED: { label: "ملغى", variant: "secondary" },
};

export default async function PurchaseReturnDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = decodeURIComponent((await params).number);
  return loadErpPage("purchases.view", async ({ orgId, can }) => {
    if (UUID_RE.test(raw)) {
      const [byId] = await db.select({ number: purchaseReturns.number }).from(purchaseReturns)
        .where(and(eq(purchaseReturns.id, raw), eq(purchaseReturns.organizationId, orgId))).limit(1);
      if (!byId) notFound();
      redirect(`/purchases/returns/${encodeURIComponent(byId.number)}`);
    }

    const [ret] = await db.select().from(purchaseReturns)
      .where(and(eq(purchaseReturns.number, raw), eq(purchaseReturns.organizationId, orgId))).limit(1);
    if (!ret) notFound();

    const entries = ret.status === "POSTED"
      ? await db.select({ number: journalEntries.number }).from(journalEntries)
        .where(and(
          eq(journalEntries.organizationId, orgId),
          eq(journalEntries.sourceType, "PURCHASE_RETURN"),
          eq(journalEntries.sourceId, ret.id),
        ))
      : [];

    const [[sup], lines, [pi], [grn], audit] = await Promise.all([
      ret.supplierId
        ? db.select({ code: suppliers.code, name: suppliers.nameAr }).from(suppliers).where(eq(suppliers.id, ret.supplierId)).limit(1)
        : Promise.resolve([undefined] as { code: string; name: string }[] | [undefined]),
      db.select({ id: purchaseReturnLines.id, qty: purchaseReturnLines.quantity, unitPrice: purchaseReturnLines.unitPrice, total: purchaseReturnLines.totalAmount, code: items.code, name: items.nameAr })
        .from(purchaseReturnLines).leftJoin(items, eq(items.id, purchaseReturnLines.itemId)).where(eq(purchaseReturnLines.purchaseReturnId, ret.id)),
      ret.purchaseInvoiceId
        ? db.select({ number: purchaseInvoices.number }).from(purchaseInvoices).where(eq(purchaseInvoices.id, ret.purchaseInvoiceId)).limit(1)
        : Promise.resolve([] as { number: string }[]),
      ret.purchaseReceiptId
        ? db.select({ number: purchaseReceipts.number }).from(purchaseReceipts).where(eq(purchaseReceipts.id, ret.purchaseReceiptId)).limit(1)
        : Promise.resolve([] as { number: string }[]),
      getDocumentAudit(orgId, ret.id),
    ]);

    const linked: DocLink[] = [];
    let backHref = "/purchases/invoices";
    if (pi) linked.push({ label: "فاتورة شراء", number: pi.number, href: `/purchases/invoices/${encodeURIComponent(pi.number)}` });
    if (grn) { const href = `/purchases/receipts/${encodeURIComponent(grn.number)}`; linked.push({ label: "إذن استلام", number: grn.number, href }); backHref = href; }
    const st = STATUS[ret.status] ?? { label: ret.status, variant: "secondary" as const };
    const canManage = can("purchases.create");

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="Undo2"
          title={fill(t("مرتجع مشتريات {0}"), [ret.number])}
          subtitle={sup ? `${sup.code} — ${sup.name}` : "مرتجع مشتريات"}
          backHref={backHref}
          action={
            <div className="flex gap-2">
              <PrintDocLink href={`/purchases/returns/${encodeURIComponent(ret.number)}/print`} />
              <ReturnDetailActions id={ret.id} type="purchase" status={ret.status} canManage={canManage} dest={backHref} />
            </div>
          }
        />

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("الحالة")}><Badge variant={st.variant}>{t(st.label)}</Badge></Field>
          <Field label={t("التاريخ")}>{dt(ret.date)}</Field>
          <Field label={t("الإجمالي")}>{fmt(ret.totalAmount)}</Field>
          {entries.length > 0 && <Field label={t("القيد")}><div className="flex flex-col gap-1">{entries.map((entry) => (
            <Link key={entry.number} href={`/accounting/journal/${encodeURIComponent(entry.number)}`} className="font-mono text-primary hover:underline" dir="ltr">{entry.number}</Link>
          ))}</div></Field>}
        </div>

        <Card>
          <CardHeader><CardTitle>{t("البنود المرتجعة")}</CardTitle><CardDescription>{t("الأصناف والكميات المرتجعة.")}</CardDescription></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-start">{t("الصنف")}</TableHead>
                  <TableHead className="text-start">{t("الكمية")}</TableHead>
                  <TableHead className="text-start">{t("السعر")}</TableHead>
                  <TableHead className="text-start">{t("الإجمالي")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="max-w-[320px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={l.name ?? undefined}><span className="font-mono text-muted-foreground">{l.code}</span> {t(l.name ?? "")}</div></TableCell>
                    <TableCell>{qty(l.qty)}</TableCell>
                    <TableCell>{fmt(l.unitPrice)}</TableCell>
                    <TableCell>{fmt(l.total)}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
              <TableFooter>
                <TableRow className="font-bold"><TableCell colSpan={3}>{t("إجمالي المرتجع")}</TableCell><TableCell>{fmt(ret.totalAmount)}</TableCell></TableRow>
              </TableFooter>
            </Table>
            {ret.notes && <p className="mt-4 text-sm text-muted-foreground">{t("ملاحظات:")} {ret.notes}</p>}
          </CardContent>
        </Card>

        <LinkedDocsCard links={linked} />
        <DocChatter kind="PURCHASE_RETURN" entityId={ret.id} entityNumber={ret.number} audit={audit} />
      </div>
    );
  });
}
