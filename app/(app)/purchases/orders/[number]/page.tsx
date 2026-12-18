import { notFound, redirect } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, eq, inArray } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { purchaseOrders, purchaseOrderLines, suppliers, items, purchaseReceipts, purchaseInvoices, unitsOfMeasure } from "@/db/schema";
import { getApprovalPolicy, getEntityApproval } from "@/lib/erp/approvals";
import { requireUser } from "@/lib/session";
import { ApprovalBanner } from "@/components/erp/approval-banner";
import { needsApproval } from "@/lib/erp/approval-policy";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { ItemThumb } from "@/components/erp/item-thumb";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";
import { OrderRowActions } from "@/components/erp/order-row-actions";
import { SalesOrderChainCancel } from "@/components/erp/sales-order-chain-cancel";
import { Field, LinkedDocsCard, UUID_RE, type DocLink } from "@/components/erp/document-detail";
import { DocChatter } from "@/components/erp/doc-chatter";
import { getDocumentAudit } from "@/lib/erp/audit";
import { displayQuantity } from "@/lib/erp/item-units";

const fmt = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qty = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

const STATUS: Record<string, { label: string; variant: "default" | "secondary" | "destructive" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" },
  CONFIRMED: { label: "مؤكّد", variant: "default" },
  PARTIALLY_RECEIVED: { label: "استلام جزئي", variant: "secondary" },
  RECEIVED: { label: "تم الاستلام", variant: "default" },
  INVOICED: { label: "مفوتر", variant: "default" },
  CLOSED: { label: "مغلق", variant: "secondary" },
  CANCELLED: { label: "ملغى", variant: "destructive" },
};

export default async function PurchaseOrderDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = decodeURIComponent((await params).number);
  return loadErpPage("purchases.view", async ({ orgId, role, can }) => {
    if (UUID_RE.test(raw)) {
      const [byId] = await db.select({ number: purchaseOrders.number }).from(purchaseOrders)
        .where(and(eq(purchaseOrders.id, raw), eq(purchaseOrders.organizationId, orgId))).limit(1);
      if (!byId) notFound();
      redirect(`/purchases/orders/${encodeURIComponent(byId.number)}`);
    }

    const [po] = await db.select().from(purchaseOrders)
      .where(and(eq(purchaseOrders.number, raw), eq(purchaseOrders.organizationId, orgId))).limit(1);
    if (!po) notFound();

    // Phase 1 — independent of each other once `po` is known.
    const [[sup], lines, grns, audit] = await Promise.all([
      po.supplierId
        ? db.select({ code: suppliers.code, name: suppliers.nameAr }).from(suppliers).where(eq(suppliers.id, po.supplierId)).limit(1)
        : Promise.resolve([undefined] as { code: string; name: string }[] | [undefined]),
      db.select({ id: purchaseOrderLines.id, qty: purchaseOrderLines.quantity, unitPrice: purchaseOrderLines.unitPrice, shipping: purchaseOrderLines.shippingPerUnit, discount: purchaseOrderLines.discountAmount, tax: purchaseOrderLines.taxAmount, total: purchaseOrderLines.totalAmount, uomFactor: purchaseOrderLines.uomFactor, uomLabel: unitsOfMeasure.nameAr, code: items.code, name: items.nameAr, image: items.image })
        .from(purchaseOrderLines).leftJoin(items, eq(items.id, purchaseOrderLines.itemId))
        .leftJoin(unitsOfMeasure, eq(unitsOfMeasure.id, purchaseOrderLines.uomId))
        .where(eq(purchaseOrderLines.purchaseOrderId, po.id)),
      db.select({ id: purchaseReceipts.id, number: purchaseReceipts.number, invoiceId: purchaseReceipts.purchaseInvoiceId })
        .from(purchaseReceipts).where(eq(purchaseReceipts.purchaseOrderId, po.id)),
      getDocumentAudit(orgId, po.id),
    ]);

    // Phase 2 — linked invoices (need the GRN invoice ids) in a single query.
    const invoiceIds = [...new Set(grns.map((g) => g.invoiceId).filter((x): x is string => !!x))];
    const invRows = invoiceIds.length
      ? await db.select({ id: purchaseInvoices.id, number: purchaseInvoices.number }).from(purchaseInvoices).where(and(eq(purchaseInvoices.organizationId, orgId), inArray(purchaseInvoices.id, invoiceIds)))
      : [];
    const invById = new Map(invRows.map((i) => [i.id, i.number]));
    const linked: DocLink[] = [];
    for (const grn of grns) {
      linked.push({ label: "إذن استلام", number: grn.number, href: `/purchases/receipts/${encodeURIComponent(grn.number)}` });
      const invNum = grn.invoiceId ? invById.get(grn.invoiceId) : undefined;
      if (invNum) linked.push({ label: "فاتورة شراء", number: invNum, href: `/purchases/invoices/${encodeURIComponent(invNum)}` });
    }
    const st = STATUS[po.status] ?? { label: po.status, variant: "secondary" as const };
    const canManage = can("purchases.create");

    // Approval control: above the company's threshold the order goes to a manager first.
    const poNeedsApproval = needsApproval(await getApprovalPolicy(orgId), { docType: "PURCHASE_ORDER", total: Number(po.totalAmount) }) != null;
    const [approval, me] = await Promise.all([getEntityApproval(orgId, po.id), requireUser()]);

    // The order is shown in the currency it was entered in; the ledger stores base (EGP),
    // so divide the stored base amounts by the rate for display.
    const docRate = Number(po.exchangeRate) || 1;
    const cur = po.currencyCode ?? "EGP";
    const isForeignDoc = docRate !== 1;
    const dfmt = (v: string | number | null) => fmt(Number(v ?? 0) / docRate);

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="ClipboardList"
          title={fill(t("أمر شراء {0}"), [po.number])}
          subtitle={sup ? `${sup.code} — ${sup.name}` : "أمر شراء"}
          backHref="/purchases/orders"
          action={
            <div className="flex gap-2">
              <OrderRowActions orderId={po.id} type="purchase" status={po.status} canManage={canManage} poNeedsApproval={poNeedsApproval} poApproved={!!po.approvedAt} />
              {po.status !== "DRAFT" && po.status !== "CANCELLED" && can("purchases.confirm") && <SalesOrderChainCancel orderId={po.id} type="purchase" />}
              <PrintDocLink href={`/purchases/orders/${encodeURIComponent(po.number)}/print`} />
            </div>
          }
        />
        <ApprovalBanner approval={approval} canDecide={can("approvals.decide")} currentUserId={me.id}
          isAdmin={role === "admin" || role === "super_admin"} />

        <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
          <Field label={t("الحالة")}><Badge variant={st.variant}>{t(st.label)}</Badge></Field>
          <Field label={t("التاريخ")}>{dt(po.date)}</Field>
          <Field label={t("الشحن")}>{dfmt(po.shippingAmount)}</Field>
          <Field label={t("الضريبة")}>{dfmt(po.taxAmount)}</Field>
          <Field label={fill(t("الإجمالي ({0})"), [cur])}>{dfmt(po.totalAmount)}</Field>
          {isForeignDoc && (
            <Field label={t("الإجمالي بالحسابات (EGP)")}>
              {fmt(po.totalAmount)} <span className="text-xs text-muted-foreground">@ {Number(po.exchangeRate).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 6 })}</span>
            </Field>
          )}
        </div>

        <Card>
          <CardHeader><CardTitle>{t("البنود")}</CardTitle><CardDescription>{t("أصناف الأمر.")}</CardDescription></CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="w-14 text-start">{t("صورة")}</TableHead>
                  <TableHead className="text-start">{t("الصنف")}</TableHead>
                  <TableHead className="text-start">{t("الكمية")}</TableHead>
                  <TableHead className="text-start">{t("السعر")}</TableHead>
                  <TableHead className="text-start">{t("الخصم")}</TableHead>
                  <TableHead className="text-start">{t("الضريبة")}</TableHead>
                  <TableHead className="text-start">{t("شحن/وحدة")}</TableHead>
                  <TableHead className="text-start">{t("الإجمالي")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <PaginatedTableRows rows={lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="w-14"><ItemThumb src={l.image} /></TableCell>
                    <TableCell className="max-w-[320px] whitespace-normal">
                      <div className="line-clamp-2 leading-snug" title={l.name ?? undefined}>{t(l.name ?? "")}</div>
                      <div className="font-mono text-xs text-muted-foreground" dir="ltr">{l.code}</div>
                    </TableCell>
                    <TableCell>
                      {(() => {
                        // A line entered in cartons reads "5 كرتونة" with the base
                        // quantity underneath — the stored number is always base.
                        const d = displayQuantity(Number(l.qty), l.uomFactor ? Number(l.uomFactor) : null, l.uomLabel, null);
                        return d.secondary
                          ? (<><span>{qty(d.primary)} {d.primaryLabel}</span><span className="block text-xs text-muted-foreground">{d.secondary}</span></>)
                          : qty(l.qty);
                      })()}
                    </TableCell>
                    <TableCell>{dfmt(l.unitPrice)}</TableCell>
                    <TableCell>{dfmt(l.discount)}</TableCell>
                    <TableCell>{dfmt(l.tax)}</TableCell>
                    <TableCell>{dfmt(l.shipping)}</TableCell>
                    <TableCell>{dfmt(l.total)}</TableCell>
                  </TableRow>
                ))} />
              </TableBody>
              <TableFooter>
                <TableRow className="font-bold">
                  <TableCell colSpan={7}>{t("الإجمالي (")}{cur})</TableCell>
                  <TableCell>{dfmt(po.totalAmount)}</TableCell>
                </TableRow>
              </TableFooter>
            </Table>
            {po.notes && <p className="mt-4 text-sm text-muted-foreground">{t("ملاحظات:")} {po.notes}</p>}
          </CardContent>
        </Card>

        <LinkedDocsCard links={linked} />
        <DocChatter kind="PURCHASE_ORDER" entityId={po.id} entityNumber={po.number} audit={audit} />
      </div>
    );
  });
}
