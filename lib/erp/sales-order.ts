import { and, eq, inArray, isNotNull, ne, notInArray } from "drizzle-orm";
import { db } from "@/lib/db";
import { salesOrders, salesOrderLines } from "@/db/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
const EPS = 1e-6;

/**
 * Recompute a sales order's status from its lines' delivered/invoiced quantities.
 *
 * CANCELLED is terminal and is never overwritten; CLOSED (stopped by hand, the rest
 * will not come) is kept too, until the order is reopened. CANCELLED — the derived status is a function
 * of the line quantities alone, so without this guard any path that moves a
 * quantity would resurrect a cancelled order (e.g. confirming a delivery drafted
 * before the cancellation would flip it back to DELIVERED). The callers block that
 * at source; this is the backstop, and it covers all of them at once.
 *
 * Returns the order's actual status after the call, not the computed one.
 */
export async function recomputeSalesOrderStatus(tx: Tx, soId: string) {
  const lines = await tx.select({ q: salesOrderLines.quantity, d: salesOrderLines.deliveredQty, inv: salesOrderLines.invoicedQty })
    .from(salesOrderLines).where(eq(salesOrderLines.salesOrderId, soId));
  const allDelivered = lines.every((l) => Number(l.d) >= Number(l.q) - EPS);
  const anyDelivered = lines.some((l) => Number(l.d) > EPS);
  const allInvoiced = lines.every((l) => Number(l.inv) >= Number(l.q) - EPS);
  const status = allInvoiced ? "INVOICED" : allDelivered ? "DELIVERED" : anyDelivered ? "PARTIALLY_DELIVERED" : "CONFIRMED";
  const updated = await tx.update(salesOrders).set({ status })
    .where(and(eq(salesOrders.id, soId), notInArray(salesOrders.status, ["CANCELLED", "CLOSED"])))
    .returning({ status: salesOrders.status });
  if (updated[0]) return updated[0].status;
  // Not updated: the order is CANCELLED or CLOSED, and keeps that status.
  const [kept] = await tx.select({ status: salesOrders.status }).from(salesOrders).where(eq(salesOrders.id, soId));
  return kept?.status ?? "CANCELLED";
}

/**
 * A marketplace order that took a return is finished: the platform refunds or replaces
 * through its own orders (a replacement is a new S02- order), never by shipping this one
 * again. But a return lowers the line's delivered/invoiced quantity, so the recompute
 * puts the order back to CONFIRMED — reserving stock for it, and handing it to the next
 * sync or «تنفيذ الدورة», which delivered and invoiced it a second time. Close it instead.
 * A manual order keeps the reopen (a returned unit there may be re-shipped).
 * Call after recomputeSalesOrderStatus on every return path.
 */
export async function closeReturnedMarketplaceOrder(tx: Tx, soId: string) {
  await tx.update(salesOrders).set({ status: "CLOSED" })
    .where(and(eq(salesOrders.id, soId), isNotNull(salesOrders.channel), ne(salesOrders.channel, "MANUAL"),
      inArray(salesOrders.status, ["CONFIRMED", "PARTIALLY_DELIVERED", "DELIVERED"])));
}

/**
 * Undoing a return: a marketplace order this module closed goes back through the
 * recompute (INVOICED again once everything is restored), and is closed again if some
 * other return still leaves it short.
 */
export async function recomputeAfterReturnReversal(tx: Tx, soId: string) {
  await tx.update(salesOrders).set({ status: "CONFIRMED" })
    .where(and(eq(salesOrders.id, soId), eq(salesOrders.status, "CLOSED"), isNotNull(salesOrders.channel), ne(salesOrders.channel, "MANUAL")));
  await recomputeSalesOrderStatus(tx, soId);
  await closeReturnedMarketplaceOrder(tx, soId);
}
