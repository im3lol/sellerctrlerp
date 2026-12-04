import { and, asc, desc, eq, isNotNull } from "drizzle-orm";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { customers, currencies, deliveryNotes, exchangeRates, salesInvoices, organizations } from "@/db/schema";
import { ErpPageHeader } from "@/components/erp/page-header";
import { SalesInvoiceFromDeliveryForm } from "@/components/erp/sales-invoice-from-delivery-form";

const dt = (d: Date) => new Date(d).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

export default async function NewSalesInvoicePage() {
  const t = await getT();
  return loadErpPage("sales.create", async ({ orgId }) => {
    const [custRows, org, dns, billed, currRows, rateRows] = await Promise.all([
      db.select({ id: customers.id, nameAr: customers.nameAr, code: customers.code }).from(customers)
        .where(eq(customers.organizationId, orgId)).orderBy(asc(customers.code)),
      db.select({ nameAr: organizations.nameAr }).from(organizations).where(eq(organizations.id, orgId)).limit(1),
      db.select({ id: deliveryNotes.id, number: deliveryNotes.number, customerId: deliveryNotes.customerId, date: deliveryNotes.date })
        .from(deliveryNotes)
        .where(and(eq(deliveryNotes.organizationId, orgId), eq(deliveryNotes.status, "DELIVERED")))
        .orderBy(desc(deliveryNotes.date), desc(deliveryNotes.number)),
      db.select({ dnId: salesInvoices.deliveryNoteId }).from(salesInvoices)
        .where(and(eq(salesInvoices.organizationId, orgId), isNotNull(salesInvoices.deliveryNoteId))),
      db.select({ code: currencies.code, nameAr: currencies.nameAr, isBase: currencies.isBase, exchangeRate: currencies.exchangeRate })
        .from(currencies)
        .where(and(eq(currencies.organizationId, orgId), eq(currencies.isActive, true)))
        .orderBy(currencies.isBase, currencies.code),
      db.select({ currencyCode: exchangeRates.currencyCode, rate: exchangeRates.rate })
        .from(exchangeRates)
        .where(eq(exchangeRates.organizationId, orgId))
        .orderBy(desc(exchangeRates.date))
        .limit(20),
    ]);

    // A confirmed delivery is billable until it already has an invoice (draft or posted).
    const billedSet = new Set(billed.map((b) => b.dnId));
    const deliveries = dns.filter((d) => !billedSet.has(d.id)).map((d) => ({ id: d.id, number: d.number, customerId: d.customerId, dateLabel: dt(d.date) }));

    // Build latest-rate map: prefer historical rates, fall back to currency snapshot
    const latestRates: Record<string, number> = {};
    for (const c of currRows) {
      latestRates[c.code] = Number(c.exchangeRate) || 1;
    }
    for (const r of rateRows) {
      if (!(r.currencyCode in latestRates)) latestRates[r.currencyCode] = Number(r.rate);
    }

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="ReceiptText" title={t("فاتورة بيع جديدة")} subtitle={t("اختر العميل ثم استدعِ إذن صرف لفوترته")} backHref="/sales/invoices" />
        <SalesInvoiceFromDeliveryForm
          orgName={org[0]?.nameAr ?? "—"}
          customers={custRows}
          deliveries={deliveries}
          currencies={currRows}
          latestRates={latestRates}
        />
      </div>
    );
  });
}
