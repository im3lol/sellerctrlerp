import { and, desc, eq, inArray, or, type SQL } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import { db } from "@/lib/db";
import type { SessionUser } from "@/lib/session";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { getEnabledModules } from "@/lib/erp/entitlements";
import { entitledPermissions } from "@/lib/erp/permission-modules";
import {
  salesInvoices, salesOrders, salesQuotations, salesReturns, deliveryNotes, receiptVouchers,
  purchaseInvoices, purchaseOrders, purchaseReturns, purchaseReceipts, paymentVouchers,
  expenses, journalEntries, stockTransfers, stockAdjustments, items,
  salesInvoiceLines, salesOrderLines, salesQuotationLines, salesReturnLines, deliveryNoteLines,
  purchaseInvoiceLines, purchaseOrderLines, purchaseReturnLines, purchaseReceiptLines,
  stockTransferLines, stockAdjustmentLines, docComments,
} from "@/db/schema";
import { itemMatches } from "@/lib/erp/item-match";
import { CHATTER_DOCS, isChatterKind } from "@/lib/erp/chatter";
import { allWordsIn, searchWords } from "@/lib/erp/search-terms";

/**
 * Find documents by their number, their notes, an outside reference written on them
 * (an Amazon order id, a bank transfer reference), or a product on their lines: any of
 * its codes (SKU, ASIN, barcode, internal code) or its name, matched the way the item
 * search matches (`itemMatches`).
 *
 * People type order ids and reminders into a document's notes and then need that
 * document back. So the search looks at the notes too, not only the number.
 *
 * Each source is gated on the permission its own list page asks for. The search never
 * shows a document that its link would then refuse to open.
 *
 * Call it inside `withOrgScope`: the explicit org filter is only a second guard.
 */

export type DocHit = {
  id: string;
  /** The document type, an Arabic label passed through `t()` by the caller. */
  label: string;
  number: string;
  href: string;
  date: Date;
  notes: string | null;
};

type Source = {
  label: string;
  permission: string;
  base: string;
  table: PgTable;
  cols: { id: AnyPgColumn; org: AnyPgColumn; number: AnyPgColumn; date: AnyPgColumn; notes: AnyPgColumn };
  /** More text columns to match on, such as references. They are not shown. */
  extra?: AnyPgColumn[];
  /** The document's lines, so a product code or name finds the documents that carry it. */
  lines?: { table: PgTable; doc: AnyPgColumn; item: AnyPgColumn };
};

const l = (table: PgTable & { itemId: AnyPgColumn }, doc: AnyPgColumn) => ({ table, doc, item: table.itemId });

const c = (t: { id: AnyPgColumn; organizationId: AnyPgColumn; number: AnyPgColumn; date: AnyPgColumn }, notes: AnyPgColumn) =>
  ({ id: t.id, org: t.organizationId, number: t.number, date: t.date, notes });

export const DOCUMENT_SOURCES: Source[] = [
  { label: "فاتورة بيع", permission: "sales.view", base: "/sales/invoices", table: salesInvoices, cols: c(salesInvoices, salesInvoices.notes), lines: l(salesInvoiceLines, salesInvoiceLines.salesInvoiceId) },
  { label: "أمر بيع", permission: "sales.view", base: "/sales/orders", table: salesOrders, cols: c(salesOrders, salesOrders.notes), extra: [salesOrders.externalOrderId], lines: l(salesOrderLines, salesOrderLines.salesOrderId) },
  { label: "عرض سعر", permission: "sales.view", base: "/sales/quotations", table: salesQuotations, cols: c(salesQuotations, salesQuotations.notes), lines: l(salesQuotationLines, salesQuotationLines.quotationId) },
  { label: "مرتجع مبيعات", permission: "sales.view", base: "/sales/returns", table: salesReturns, cols: c(salesReturns, salesReturns.notes), extra: [salesReturns.externalReturnId], lines: l(salesReturnLines, salesReturnLines.salesReturnId) },
  { label: "إذن صرف", permission: "sales.view", base: "/sales/deliveries", table: deliveryNotes, cols: c(deliveryNotes, deliveryNotes.notes), lines: l(deliveryNoteLines, deliveryNoteLines.deliveryNoteId) },
  { label: "سند قبض", permission: "sales.view", base: "/sales/receipts", table: receiptVouchers, cols: c(receiptVouchers, receiptVouchers.notes), extra: [receiptVouchers.reference] },
  { label: "فاتورة شراء", permission: "purchases.view", base: "/purchases/invoices", table: purchaseInvoices, cols: c(purchaseInvoices, purchaseInvoices.notes), lines: l(purchaseInvoiceLines, purchaseInvoiceLines.purchaseInvoiceId) },
  { label: "أمر شراء", permission: "purchases.view", base: "/purchases/orders", table: purchaseOrders, cols: c(purchaseOrders, purchaseOrders.notes), lines: l(purchaseOrderLines, purchaseOrderLines.purchaseOrderId) },
  { label: "مرتجع مشتريات", permission: "purchases.view", base: "/purchases/returns", table: purchaseReturns, cols: c(purchaseReturns, purchaseReturns.notes), lines: l(purchaseReturnLines, purchaseReturnLines.purchaseReturnId) },
  { label: "إذن استلام", permission: "purchases.view", base: "/purchases/receipts", table: purchaseReceipts, cols: c(purchaseReceipts, purchaseReceipts.notes), lines: l(purchaseReceiptLines, purchaseReceiptLines.purchaseReceiptId) },
  { label: "سند صرف", permission: "purchases.view", base: "/purchases/payments", table: paymentVouchers, cols: c(paymentVouchers, paymentVouchers.notes), extra: [paymentVouchers.reference] },
  { label: "مصروف", permission: "accounting.view", base: "/accounting/expenses", table: expenses, cols: c(expenses, expenses.notes), extra: [expenses.reference] },
  { label: "قيد يومية", permission: "accounting.view", base: "/accounting/journal", table: journalEntries, cols: c(journalEntries, journalEntries.description), extra: [journalEntries.reference] },
  { label: "تحويل مخزني", permission: "inventory.view", base: "/inventory/transfers", table: stockTransfers, cols: c(stockTransfers, stockTransfers.notes), lines: l(stockTransferLines, stockTransferLines.stockTransferId) },
  { label: "تسوية مخزون", permission: "inventory.view", base: "/inventory/adjustments", table: stockAdjustments, cols: c(stockAdjustments, stockAdjustments.notes), lines: l(stockAdjustmentLines, stockAdjustmentLines.stockAdjustmentId) },
];

/** The sources this member may open, given their entitled permissions. */
export function allowedDocumentSources(permissions: ReadonlySet<string>): Source[] {
  return DOCUMENT_SOURCES.filter((s) => permissions.has(s.permission));
}

export async function searchDocuments(
  orgId: string, query: string, permissions: ReadonlySet<string>, limit: number,
): Promise<DocHit[]> {
  const q = query.trim();
  if (q.length < 2 || !searchWords(q).length) return [];
  // Products the term names, once for every source. Capped: a name fragment that matches
  // hundreds of products is not a way to find one document.
  const itemIds = (await db.select({ id: items.id }).from(items)
    .where(and(eq(items.organizationId, orgId), itemMatches(orgId, q))).limit(50)).map((r) => r.id);
  const per = await Promise.all(allowedDocumentSources(permissions).map(async (s) => {
    // Every word in the number, the notes or a reference — in any order.
    const conds: SQL[] = [allWordsIn(q, [s.cols.number, s.cols.notes, ...(s.extra ?? [])])].filter((x): x is SQL => !!x);
    if (s.lines && itemIds.length) {
      conds.push(inArray(s.cols.id, db.select({ id: s.lines.doc }).from(s.lines.table).where(inArray(s.lines.item, itemIds))));
    }
    if (!conds.length) return [];
    const rows = await db
      .select({ id: s.cols.id, number: s.cols.number, date: s.cols.date, notes: s.cols.notes })
      .from(s.table)
      .where(and(eq(s.cols.org, orgId), or(...conds)))
      .orderBy(desc(s.cols.date))
      .limit(limit);
    return rows.map((r): DocHit => ({
      id: String(r.id),
      label: s.label,
      number: String(r.number),
      href: `${s.base}/${encodeURIComponent(String(r.number))}`,
      date: r.date as Date,
      notes: (r.notes as string | null) ?? null,
    }));
  }));
  // Comments on a document find the document; the comment shows as the snippet.
  const kinds = Object.entries(CHATTER_DOCS).filter(([, d]) => permissions.has(d.perm)).map(([k]) => k);
  const onComment = kinds.length ? allWordsIn(q, [docComments.body]) : undefined;
  const said = onComment ? await db.select({ kind: docComments.kind, id: docComments.entityId, number: docComments.entityNumber, body: docComments.body, at: docComments.createdAt })
    .from(docComments).where(and(eq(docComments.organizationId, orgId), inArray(docComments.kind, kinds), onComment))
    .orderBy(desc(docComments.createdAt)).limit(limit) : [];
  const seen = new Set(per.flat().map((h) => h.id));
  const comments = said.flatMap((c): DocHit[] => {
    if (!c.number || !isChatterKind(c.kind) || seen.has(c.id)) return [];
    seen.add(c.id);
    const d = CHATTER_DOCS[c.kind];
    return [{ id: c.id, label: d.label, number: c.number, href: `${d.path}/${encodeURIComponent(c.number)}`, date: c.at, notes: `💬 ${c.body}` }];
  });
  return [...per.flat(), ...comments].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, limit);
}

/**
 * Keep runs like `111-5094980-3518665` in order inside Arabic text.
 *
 * After an Arabic letter the bidi algorithm reads digits as Arabic numbers, and a hyphen
 * between Arabic numbers does not join them. So an Amazon order id shows reversed. Each
 * code with a digit in it is wrapped in an LTR isolate (U+2066 … U+2069) so it renders as it was typed.
 */
export function isolateNumbers(text: string): string {
  // The whole code, letters included: wrapping only `2026-0003` of `DLV-2026-0003`
  // splits it, and the prefix then shows on the wrong side.
  return text.replace(/[A-Za-z0-9]+(?:[-/.][A-Za-z0-9]+)+|\d+/g, (m) => /\d/.test(m) ? `\u2066${m}\u2069` : m);
}

/** A short piece of the notes around the match, so the row shows why it was found. */
export function notesSnippet(notes: string | null, query: string, width = 80): string | null {
  if (!notes) return null;
  const flat = notes.replace(/\s+/g, " ").trim();
  if (flat.length <= width) return flat;
  const low = flat.toLowerCase();
  const at = [query.trim().toLowerCase(), ...searchWords(query)].map((w) => low.indexOf(w)).find((i) => i >= 0) ?? -1;
  if (at < 0) return flat.slice(0, width) + "…";
  const start = Math.max(0, Math.min(at - Math.floor(width / 3), flat.length - width));
  return (start > 0 ? "…" : "") + flat.slice(start, start + width) + (start + width < flat.length ? "…" : "");
}

/**
 * The member's permissions in this org, less the modules the plan does not include.
 * This is the same set `requireErpModule` checks a page against.
 */
export async function searchPermissions(orgId: string, user: SessionUser): Promise<Set<string>> {
  const access = await getMemberAccess(orgId, user);
  if (!access.role) return new Set();
  const modules = user.role === "system_admin" ? null : await getEnabledModules(orgId);
  return entitledPermissions(access.permissions, modules, "sales.view");
}
