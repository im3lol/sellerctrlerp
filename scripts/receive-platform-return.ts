/**
 * One-off: confirm a marketplace return as RECEIVED SELLABLE on a given date — the same
 * steps as confirmPlatformReturnAction (credit note → delivery return off the original
 * delivery → stamp), except the restock is dated when the unit actually came back
 * instead of today, so a later resale of that unit doesn't precede its return.
 *   npx tsx --tsconfig tsconfig.script.json scripts/receive-platform-return.ts <orgId> <userId> <SR-number> <YYYY-MM-DD>
 */
import { and, desc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope, withPlatformScope } from "@/lib/db-scope";
import { users, salesReturns, salesReturnLines, deliveryNotes, platformReturns } from "@/db/schema";
import { runWithErpContext } from "@/lib/erp/erp-context";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { confirmSalesReturnAction, createDeliveryReturnAction } from "@/app/actions/erp/sales-returns";
import type { SessionUser } from "@/lib/session";

async function main() {
  const [orgId, userId, number, date] = process.argv.slice(2);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) throw new Error("date YYYY-MM-DD required");
  const access = await withPlatformScope(async () => { const [u] = await db.select().from(users).where(eq(users.id, userId)); return getMemberAccess(orgId, { id: u.id, role: u.role } as SessionUser); });
  const ctx = { userId, orgId, role: access.role!, permissions: new Set<string>(access.permissions) };
  const out = await runWithErpContext(ctx, () => withOrgScope(orgId, false, async () => {
    const [money] = await db.select().from(salesReturns).where(and(eq(salesReturns.organizationId, orgId), eq(salesReturns.number, number))).limit(1);
    if (!money || money.deliveryNoteId || !money.salesOrderId) throw new Error("not a marketplace money return");
    if (money.status === "DRAFT") {
      const r = await confirmSalesReturnAction(money.id, { disposition: "SELLABLE", viaPlatform: true, damagedWarehouseId: null });
      if ("error" in r) throw new Error(r.error);
    }
    const [dn] = await db.select({ id: deliveryNotes.id }).from(deliveryNotes)
      .where(and(eq(deliveryNotes.organizationId, orgId), eq(deliveryNotes.salesOrderId, money.salesOrderId))).orderBy(desc(deliveryNotes.createdAt)).limit(1);
    const lines = await db.select({ itemId: salesReturnLines.itemId, quantity: salesReturnLines.quantity }).from(salesReturnLines).where(eq(salesReturnLines.salesReturnId, money.id));
    if (!dn || !lines.length) throw new Error("no delivery to restock from");
    const created = await createDeliveryReturnAction({ deliveryNoteId: dn.id, date, lines: lines.map((l) => ({ itemId: l.itemId, quantity: Number(l.quantity), unitPrice: 0 })) });
    if (!created.ok || !created.id) throw new Error(("error" in created && created.error) || "delivery return failed");
    const c = await confirmSalesReturnAction(created.id, { disposition: "SELLABLE", damagedWarehouseId: null });
    if ("error" in c) throw new Error(c.error);
    await db.update(platformReturns).set({ status: "SELLABLE" }).where(and(eq(platformReturns.organizationId, orgId), eq(platformReturns.salesReturnId, money.id)));
    return { credit: number, restock: created.id };
  }));
  console.log(JSON.stringify(out));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
