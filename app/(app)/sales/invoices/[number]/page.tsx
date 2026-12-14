import { notFound, redirect } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, eq, or, inArray } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { salesInvoices, salesInvoiceLines, customers, items, deliveryNotes, salesReturns, receiptVouchers, receiptLines } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { SalesInvoiceDetailActions } from "@/components/erp/sales-invoice-detail-actions";
import { docLinkUrl } from "@/lib/erp/doc-link";
import { Field, LinkedDocsCard, UUID_RE, type DocLink } from "@/components/erp/document-detail";
import { DocChatter } from "@/components/erp/doc-chatter";
import { getDocumentAudit } from "@/lib/erp/audit";
import { AttachmentsCard } from "@/components/erp/attachments-card";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";

const fmt = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  POSTED: { label: "مرحّلة", variant: "default" },
  PARTIAL_PAID: { label: "مدفوعة جزئياً", variant: "default" },
  PAID: { label: "مدفوعة", variant: "default" },
  CANCELLED: { label: "ملغاة", variant: "destructive" },
};

export default async function SalesInvoiceDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = decodeURIComponent((await params).number);
  return loadErpPage("sales.view", async ({ orgId, can }) => {
    if (UUID_RE.test(raw)) {
      const [byId] = await db.select({ number: salesInvoices.number }).from(salesInvoices)
        .where(and(eq(salesInvoices.id, raw), eq(salesInvoices.organizationId, orgId))).limit(1);
      if (!byId) notFound();
      redirect(`/sales/invoices/${encodeURIComponent(byId.number)}`);
    }

    const [inv] = await db.select().from(salesInvoices)
      .where(and(eq(salesInvoices.number, raw), eq(salesInvoices.organizationId, orgId))).limit(1);
    if (!inv) notFound();

    const [[cust], lines, [dn], rets, audit] = await Promise.all([
      inv.customerId
        ? db.select({ code: customers.code, name: customers.nameAr, phone: customers.phone, email: customers.email }).from(customers).where(eq(customers.id, inv.customerId)).limit(1)
        : Promise.resolve([undefined] as { code: string; name: string; phone: string | null; email: string | null }[] | [undefined]),
      db.select({ id: salesInvoiceLines.id, qty: salesInvoiceLines.quantity, unitPrice: salesInvoiceLines.unitPrice, discount: salesInvoiceLines.discountAmount, tax: salesInvoiceLines.taxAmount, total: salesInvoiceLines.totalAmount, code: items.code, name: items.nameAr })
        .from(salesInvoiceLines).leftJoin(items, eq(items.id, salesInvoiceLines.itemId)).where(eq(salesInvoiceLines.salesInvoiceId, inv.id)),
      inv.deliveryNoteId
        ? db.select({ number: deliveryNotes.number }).from(deliveryNotes).where(eq(deliveryNotes.id, inv.deliveryNoteId)).limit(1)
        : Promise.resolve([] as { number: string }[]),
      db.select({ number: salesReturns.number, status: salesReturns.status, total: salesReturns.totalAmount }).from(salesReturns)
        .where(and(eq(salesReturns.salesInvoiceId, inv.id), eq(salesReturns.organizationId, orgId))),
      getDocumentAudit(orgId, inv.id),
    ]);
    // A receipt points at the invoice directly, or allocates to it through its lines.
    const receipts = await db.selectDistinct({ number: receiptVouchers.number, status: receiptVouchers.status }).from(receiptVouchers)
      .where(and(eq(receiptVouchers.organizationId, orgId), or(
        eq(receiptVouchers.salesInvoiceId, inv.id),
        inArray(receiptVouchers.id, db.select({ id: receiptLines.receiptVoucherId }).from(receiptLines).where(eq(receiptLines.salesInvoiceId, inv.id))),
      )));

    const linked: DocLink[] = [];
    if (dn) linked.push({ label: "إذن صرف", number: dn.number, href: `/sales/deliveries/${encodeURIComponent(dn.number)}` });
    for (const r of rets) linked.push({ label: r.status === "POSTED" ? "مرتجع مبيعات" : "مرتجع (مسودة)", number: r.number, href: `/sales/returns/${encodeURIComponent(r.number)}` });
    for (const r of receipts) linked.push({ label: "سند قبض", number: r.number, href: `/sales/receipts/${encodeURIComponent(r.number)}` });
    const postedReturns = rets.filter((r) => r.status === "POSTED");
    const hasReturn = postedReturns.length > 0;
    const returnedTotal = postedReturns.reduce((sum, r) => sum + Number(r.total), 0);
    // Below zero the customer paid more than they now owe (a return after payment): that is a
    // credit in their favour, not a negative debt, so it gets its own label.
    const balance = Number(inv.balanceDue);
    const st = STATUS[inv.status] ?? { label: inv.status, variant: "secondary" as const };
    const canPost = can("accounting.post");
    const canManage = can("sales.create");
    const canCollect = can("sales.collect");
    // A customer link only for an invoice the customer may see — not a draft, not a cancelled one.
    const link = process.env.APP_URL && inv.status !== "DRAFT" && inv.status !== "CANCELLED"
      ? docLinkUrl(process.env.APP_URL, { o: orgId, k: "SI", id: inv.id }) : null;

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="ReceiptText"
          title={fill(t("فاتورة بيع {0}"), [inv.number])}
          subtitle={cust ? `${cust.code} — ${cust.name}` : "فاتورة بيع"}
          backHref="/sales/invoices"
          action={<SalesInvoiceDetailActions id={inv.id} number={inv.number} status={inv.status} canPost={canPost} canManage={canManage} canCollect={canCollect} balanceDue={String(inv.balanceDue)} totalAmount={String(inv.totalAmount)} customerPhone={cust?.phone ?? null} customerEmail={cust?.email ?? null} link={link} />}
        />

        <div className="grid grid-cols-2 gap-3 sm:gap-4 lg:grid-cols-4">
          <Field label={t("الحالة")}><div className="flex items-center gap-2"><Badge variant={st.variant}>{t(st.label)}</Badge>{hasReturn && <Badge variant="destructive">{t("مرتجع")}</Badge>}</div></Field>
          <Field label={t("التاريخ")}>{dt(inv.date)}</Field>
          <Field label={t("الإجمالي")}>{fmt(inv.totalAmount)}</Field>
          <Field label={t("المدفوع")}>{fmt(inv.paidAmount)}</Field>
          {balance < 0 ? (
            <Field label={t("رصيد للعميل")}>
              <span className="text-amber-700 dark:text-amber-400">{fmt(-balance)}</span>
              <span className="mt-0.5 block text-xs font-normal text-muted-foreground">{t("مستحق للعميل بعد المرتجع")}</span>
            </Field>
          ) : (
            <Field label={t("المتبقّي")}>{fmt(balance)}</Field>
          )}
          {hasReturn && <Field label={t("المرتجعات")}><span className="text-destructive">{fmt(returnedTotal)}</span></Field>}
          {Number(inv.refundedAmount)>0&&<Field label={t("المبلغ المردود للعميل")}>{fmt(inv.refundedAmount)}</Field>}
          {inv.foreignAmount && inv.currencyCode && (
            <Field label={t("بالعملة الأجنبية")}>{fmt(inv.foreignAmount)} {inv.currencyCode} <span className="text-xs text-muted-foreground">{t("(سعر الصرف")} {Number(inv.exchangeRate)})</span></Field>
          )}
        </div>

        <Card>
          <CardHeader><CardTitle>{t("البنود")}</CardTitle><CardDescription>{t("أصناف الفاتورة.")}</CardDescription></CardHeader>
          <CardContent>
            {/* On a phone six columns cut off the item name and push the total off screen;
                each line reads better as a small block. */}
            <ul className="divide-y sm:hidden">
              {lines.map((l) => (
                <li key={l.id} className="py-3 first:pt-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <div className="font-medium leading-snug">{t(l.name ?? "")}</div>
                      <div className="font-mono text-xs text-muted-foreground">{l.code}</div>
                    </div>
                    <div className="shrink-0 font-semibold tabular-nums">{fmt(l.total)}</div>
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground tabular-nums">
                    {qty(l.qty)} × {fmt(l.unitPrice)}
                    {Number(l.discount) > 0 && <> · {t("الخصم")} {fmt(l.discount)}</>}
                    {Number(l.tax) > 0 && <> · {t("الضريبة")} {fmt(l.tax)}</>}
                  </div>
                </li>
              ))}
            </ul>
            <Table className="hidden sm:table">
              <TableHeader>
                <TableRow>
                  <TableHead className="text-start">{t("الصنف")}</TableHead>
                  <TableHead className="text-start">{t("الكمية")}</TableHead>
                  <TableHead className="text-start">{t("السعر")}</TableHead>
                  <TableHead className="text-start">{t("الخصم")}</TableHead>
                  <TableHead className="text-start">{t("الضريبة")}</TableHead>
                  <TableHead className="text-start">{t("الإجمالي")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <PaginatedTableRows rows={lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="max-w-[320px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={l.name ?? undefined}><span className="font-mono text-muted-foreground">{l.code}</span> {t(l.name ?? "")}</div></TableCell>
                    <TableCell>{qty(l.qty)}</TableCell>
                    <TableCell>{fmt(l.unitPrice)}</TableCell>
                    <TableCell>{fmt(l.discount)}</TableCell>
                    <TableCell>{fmt(l.tax)}</TableCell>
                    <TableCell>{fmt(l.total)}</TableCell>
                  </TableRow>
                ))} />
              </TableBody>
            </Table>

            <div className="mt-4 flex flex-col items-end gap-1 text-sm">
              <div>{t("الإجمالي الفرعي:")} <span className="font-medium">{fmt(inv.subtotal)}</span></div>
              <div>{t("الخصم:")} <span className="font-medium">{fmt(inv.discountAmount)}</span></div>
              <div>{t("الضريبة:")} <span className="font-medium">{fmt(inv.taxAmount)}</span></div>
              {Number(inv.shippingAmount) > 0 && <div>{t("الشحن:")} <span className="font-medium">{fmt(inv.shippingAmount)}</span></div>}
              <div className="text-base font-bold text-primary">{t("الإجمالي للكل:")} {fmt(inv.totalAmount)}</div>
            </div>
            {inv.notes && <p className="mt-4 text-sm text-muted-foreground">{t("ملاحظات:")} {inv.notes}</p>}
          </CardContent>
        </Card>

        <AttachmentsCard entityType="SALES_INVOICE" entityId={inv.id} canManage={canManage} />
        <LinkedDocsCard links={linked} />
        <DocChatter kind="SALES_INVOICE" entityId={inv.id} entityNumber={inv.number} audit={audit} />
      </div>
    );
  });
}
