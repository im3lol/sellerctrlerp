import "server-only";
import { and, asc, desc, eq, gte, inArray, lte, notInArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  deliveryNotes, fbaReimbursements, itemCodes, manualExpenses, marketplaceSettlementTxns, salesInvoices,
  salesOrderLines, salesOrders, salesPlatforms, salesReturns, stockMovements,
} from "@/db/schema";
import { normalizeCode } from "@/lib/erp/item-codes";
import { cairoRange } from "./cairo-day";
import { computePnl, type PnlInput, type PnlResult } from "./pnl-core";

/**
 * One P&L per sales platform (each Amazon account, Noon, …) for a period of Cairo days.
 *
 *  - Sales: the platform's confirmed orders by ORDER day (Cairo), each line's amount.
 *  - Cost: what the goods cost when they LEFT stock — the cost the delivery (or a direct invoice) posted to
 *    the stock ledger at the average of that moment. It never moves afterwards, so a later purchase at a
 *    different price does not restate last month. An order with nothing (or only part) out of stock yet has
 *    no full cost: it is counted in «أوردرات تكلفتها ناقصة», never shown as pure profit.
 *  - Returns that came back into stock take their cost off, by the return's day.
 *  - Refunds, the marketplace's fees, ads, storage, subscription and reimbursements: the settlement
 *    transactions by POSTING day (Cairo).
 *  - Reimbursed units' cost: units Amazon paid cash for × the item's average cost on the approval day.
 *  - Manual expenses by their date; a shared one (no platform) is split equally between the platforms.
 * Runs inside the caller's company scope.
 */

const n = (v: unknown) => Number(v ?? 0) || 0;
const FEE_KIND = (type: string, description: string): PnlInput["fees"][number]["kind"] => {
  const t = `${type} ${description}`;
  if (/advertis|productads|sponsored/i.test(t)) return "ads";
  if (/storage/i.test(t)) return "storage";
  if (/subscription/i.test(t)) return "subscription";
  return "amazon";
};
const isReimbursement = (type: string, description: string) => /reimburs|safe-?t/i.test(`${type} ${description}`);
const isTransfer = (type: string) => /transfer|disburse|payout/i.test(type);

/** The company's active sales platforms — the report's columns. */
export async function pnlAccounts(orgId: string): Promise<{ id: string; code: string; name: string }[]> {
  return db.select({ id: salesPlatforms.id, code: salesPlatforms.code, name: salesPlatforms.name }).from(salesPlatforms)
    .where(and(eq(salesPlatforms.organizationId, orgId), eq(salesPlatforms.isActive, true)))
    .orderBy(asc(salesPlatforms.code));
}

/** OUT is a sale (adds cost), IN is goods coming back (takes it away). */
const signedCost = sql<string>`coalesce(sum(case when ${stockMovements.type} = 'OUT' then ${stockMovements.totalCost} else -${stockMovements.totalCost} end), 0)`;
const signedQty = sql<string>`coalesce(sum(case when ${stockMovements.type} = 'OUT' then ${stockMovements.quantity} else -${stockMovements.quantity} end), 0)`;

export async function pnlInput(orgId: string, accounts: { id: string; code: string }[], from: string, to: string): Promise<PnlInput> {
  const range = cairoRange(from, to);
  const codes = accounts.map((a) => a.code);
  const input: PnlInput = { accounts: codes, orders: [], refunds: [], reimbursements: [], fees: [], manualExpenses: [] };
  if (!accounts.length) return input;
  const codeOf = new Map(accounts.map((a) => [a.id, a.code]));

  // Sales: one row per order, its lines summed.
  const orders = await db.select({
    id: salesOrders.id, platformId: salesOrders.platformId, channel: salesOrders.channel,
    total: sql<string>`coalesce(sum(${salesOrderLines.totalAmount}), 0)`,
    quantity: sql<string>`coalesce(sum(${salesOrderLines.quantity}), 0)`,
  }).from(salesOrders).innerJoin(salesOrderLines, eq(salesOrderLines.salesOrderId, salesOrders.id))
    .where(and(eq(salesOrders.organizationId, orgId), notInArray(salesOrders.status, ["DRAFT", "CANCELLED"]),
      gte(salesOrders.date, range.from), lte(salesOrders.date, range.to)))
    .groupBy(salesOrders.id);
  const mine = orders.flatMap((o) => {
    const account = (o.platformId && codeOf.get(o.platformId)) || (codes.includes(o.channel) ? o.channel : null);
    return account ? [{ ...o, account }] : [];
  });

  // Their cost, as the stock ledger posted it when the goods left (deliveries, and invoices that move stock).
  const cost = new Map<string, { cost: number; qty: number }>();
  const ids = mine.map((o) => o.id);
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const [viaDelivery, viaInvoice] = await Promise.all([
      db.select({ orderId: deliveryNotes.salesOrderId, cost: signedCost, qty: signedQty }).from(stockMovements)
        .innerJoin(deliveryNotes, and(eq(deliveryNotes.id, stockMovements.referenceId), eq(stockMovements.referenceType, "DELIVERY")))
        .where(and(eq(stockMovements.organizationId, orgId), inArray(deliveryNotes.salesOrderId, chunk)))
        .groupBy(deliveryNotes.salesOrderId),
      db.select({ orderId: salesInvoices.salesOrderId, cost: signedCost, qty: signedQty }).from(stockMovements)
        .innerJoin(salesInvoices, and(eq(salesInvoices.id, stockMovements.referenceId), eq(stockMovements.referenceType, "SALES_INVOICE")))
        .where(and(eq(stockMovements.organizationId, orgId), inArray(salesInvoices.salesOrderId, chunk)))
        .groupBy(salesInvoices.salesOrderId),
    ]);
    for (const r of [...viaDelivery, ...viaInvoice]) {
      if (!r.orderId) continue;
      const c = cost.get(r.orderId) ?? { cost: 0, qty: 0 };
      c.cost += n(r.cost); c.qty += n(r.qty);
      cost.set(r.orderId, c);
    }
  }
  for (const o of mine) {
    const c = cost.get(o.id) ?? { cost: 0, qty: 0 };
    // Known only when every piece has left stock at a real cost; a part shipped still adds what it cost.
    const known = c.cost > 0 && c.qty >= n(o.quantity) - 0.0001;
    input.orders.push({ account: o.account, itemPrice: n(o.total), quantity: n(o.quantity), cost: c.cost, costKnown: known });
  }

  // Returns that came back into stock take their cost off, by the return's day.
  const back = await db.select({ channel: salesReturns.channel, cost: signedCost }).from(stockMovements)
    .innerJoin(salesReturns, and(eq(salesReturns.id, stockMovements.referenceId), eq(stockMovements.referenceType, "SALES_RETURN")))
    .where(and(eq(stockMovements.organizationId, orgId), inArray(salesReturns.channel, codes),
      gte(stockMovements.date, range.from), lte(stockMovements.date, range.to)))
    .groupBy(salesReturns.channel);
  for (const r of back) {
    if (r.channel && n(r.cost)) input.orders.push({ account: r.channel, itemPrice: 0, quantity: 0, cost: n(r.cost), costKnown: true });
  }

  // Money the marketplace reported, by posting day.
  const txns = await db.select({
    account: marketplaceSettlementTxns.channel, type: marketplaceSettlementTxns.type, orderId: marketplaceSettlementTxns.orderId,
    description: marketplaceSettlementTxns.description, productSales: marketplaceSettlementTxns.productSales,
    sellingFees: marketplaceSettlementTxns.sellingFees, fbaFees: marketplaceSettlementTxns.fbaFees,
    otherTransactionFees: marketplaceSettlementTxns.otherTransactionFees, total: marketplaceSettlementTxns.total,
  }).from(marketplaceSettlementTxns)
    .where(and(eq(marketplaceSettlementTxns.organizationId, orgId), inArray(marketplaceSettlementTxns.channel, codes),
      gte(marketplaceSettlementTxns.postedAt, range.from), lte(marketplaceSettlementTxns.postedAt, range.to)));
  for (const t of txns) {
    const type = t.type ?? "", desc = t.description ?? "";
    if (t.orderId && /^(order|refund)$/i.test(type)) {
      if (/^refund$/i.test(type)) input.refunds.push({ account: t.account, amount: -n(t.productSales) });
      const fees = -(n(t.sellingFees) + n(t.fbaFees) + n(t.otherTransactionFees));
      if (fees) input.fees.push({ account: t.account, kind: "amazon", amount: fees });
    } else if (isReimbursement(type, desc)) {
      input.reimbursements.push({ account: t.account, amount: n(t.total), productCost: 0 });
    } else if (!isTransfer(type) && n(t.total)) {
      input.fees.push({ account: t.account, kind: FEE_KIND(type, desc), amount: -n(t.total) });
    }
  }

  // The cost of units Amazon paid cash for: the item's average cost on the approval day.
  const reimb = await db.select({ account: fbaReimbursements.channel, sku: fbaReimbursements.sku, at: fbaReimbursements.approvalDate, cashQty: fbaReimbursements.quantityReimbursedCash })
    .from(fbaReimbursements)
    .where(and(eq(fbaReimbursements.organizationId, orgId), inArray(fbaReimbursements.channel, codes),
      gte(fbaReimbursements.approvalDate, range.from), lte(fbaReimbursements.approvalDate, range.to)));
  for (const r of reimb) {
    if (!r.sku || !r.at || n(r.cashQty) <= 0) continue;
    const [code] = await db.select({ itemId: itemCodes.itemId }).from(itemCodes)
      .where(and(eq(itemCodes.organizationId, orgId), eq(itemCodes.normalizedCode, normalizeCode(r.sku)))).limit(1);
    const unit = code ? await averageCostAt(orgId, code.itemId, r.at) : 0;
    if (unit) input.reimbursements.push({ account: r.account, amount: 0, productCost: unit * n(r.cashQty) });
  }

  const manual = await db.select({ account: manualExpenses.channel, amount: manualExpenses.amount }).from(manualExpenses)
    .where(and(eq(manualExpenses.organizationId, orgId), gte(manualExpenses.date, from), lte(manualExpenses.date, to)));
  input.manualExpenses = manual.map((m) => ({ account: m.account, amount: n(m.amount) }));
  return input;
}

/** An item's average cost at an instant, from the last stock movement before it (any warehouse). */
async function averageCostAt(orgId: string, itemId: string, at: Date): Promise<number> {
  const [m] = await db.select({ qty: stockMovements.balanceQuantity, value: stockMovements.balanceValue, unit: stockMovements.unitCost })
    .from(stockMovements)
    .where(and(eq(stockMovements.organizationId, orgId), eq(stockMovements.itemId, itemId), lte(stockMovements.date, at)))
    .orderBy(desc(stockMovements.date)).limit(1);
  if (!m) return 0;
  return n(m.qty) > 0 ? n(m.value) / n(m.qty) : n(m.unit);
}

/** The P&L of these platforms for [from, to] (Cairo days, YYYY-MM-DD). */
export async function accountPnl(orgId: string, accounts: { id: string; code: string }[], from: string, to: string): Promise<PnlResult> {
  return computePnl(await pnlInput(orgId, accounts, from, to));
}

export type ManualExpenseRow = { id: string; date: string; amount: number; channel: string | null; description: string };
export async function listManualExpenses(orgId: string, from: string, to: string): Promise<ManualExpenseRow[]> {
  const rows = await db.select().from(manualExpenses)
    .where(and(eq(manualExpenses.organizationId, orgId), gte(manualExpenses.date, from), lte(manualExpenses.date, to)))
    .orderBy(desc(manualExpenses.date), asc(manualExpenses.createdAt));
  return rows.map((r) => ({ id: r.id, date: r.date, amount: n(r.amount), channel: r.channel, description: r.description }));
}
