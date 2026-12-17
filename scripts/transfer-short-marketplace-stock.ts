/**
 * One-off: marketplace orders parked «بانتظار توفّر المخزون» whose item has stock in
 * another warehouse — move exactly the short quantity into the platform's warehouse with
 * one stock transfer (same create/confirm actions as the transfers screen), so the next
 * fulfil run can complete them. Only what the parked orders need moves; the rest stays.
 *
 *   DATABASE_URL=… npx tsx --tsconfig tsconfig.script.json \
 *     scripts/transfer-short-marketplace-stock.ts <orgId> <userId> <YYYY-MM-DD> [--apply]
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope, withPlatformScope } from "@/lib/db-scope";
import { salesOrders, salesOrderLines, users, warehouses, items } from "@/db/schema";
import { runWithErpContext } from "@/lib/erp/erp-context";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { currentStock } from "@/lib/erp/inventory";
import { createStockTransferAction, confirmStockTransferAction } from "@/app/actions/erp/stock-transfers";
import type { SessionUser } from "@/lib/session";

async function main() {
  const [orgId, userId, date] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const apply = process.argv.includes("--apply");
  if (!orgId || !userId || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "")) { console.error("usage: <orgId> <userId> <YYYY-MM-DD> [--apply]"); process.exit(2); }

  const access = await withPlatformScope(async () => {
    const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u) throw new Error("user not found");
    return getMemberAccess(orgId, { id: u.id, role: u.role } as SessionUser);
  });
  const ctx = { userId, orgId, role: access.role!, permissions: new Set<string>(access.permissions) };

  await runWithErpContext(ctx, () => withOrgScope(orgId, false, async () => {
    const need = await db.select({ itemId: salesOrderLines.itemId, to: salesOrderLines.warehouseId, qty: sql<string>`sum(${salesOrderLines.quantity} - ${salesOrderLines.deliveredQty})`, orders: sql<string>`string_agg(${salesOrders.number}, ', ')` })
      .from(salesOrderLines).innerJoin(salesOrders, eq(salesOrders.id, salesOrderLines.salesOrderId))
      .where(and(eq(salesOrders.organizationId, orgId), eq(salesOrders.status, "CONFIRMED"), sql`${salesOrders.channel} <> 'MANUAL'`))
      .groupBy(salesOrderLines.itemId, salesOrderLines.warehouseId);
    const whs = await db.select({ id: warehouses.id, code: warehouses.code }).from(warehouses).where(and(eq(warehouses.organizationId, orgId), eq(warehouses.isActive, true)));
    const codes = new Map((await db.select({ id: items.id, code: items.code }).from(items).where(inArray(items.id, need.map((n) => n.itemId).concat("-")))).map((i) => [i.id, i.code]));

    const lines: { itemId: string; fromWarehouseId: string; toWarehouseId: string; quantity: number }[] = [];
    for (const n of need) {
      if (!n.to) continue;
      let short = Number(n.qty) - (await currentStock(orgId, n.itemId, n.to)).quantity;
      for (const w of whs) {
        if (short <= 1e-9 || w.id === n.to) continue;
        const q = Math.min(short, (await currentStock(orgId, n.itemId, w.id)).quantity);
        if (q <= 1e-9) continue;
        lines.push({ itemId: n.itemId, fromWarehouseId: w.id, toWarehouseId: n.to, quantity: q });
        console.log(`${codes.get(n.itemId)}: ${q} from ${w.code} (${n.orders})`);
        short -= q;
      }
      if (short > 1e-9) console.log(`${codes.get(n.itemId)}: still short ${short} (${n.orders})`);
    }
    if (!apply || lines.length === 0) { console.log(apply ? "nothing to move" : "dry run — pass --apply"); return; }
    const c = await createStockTransferAction({ date, notes: "تحويل لمخزن أمازون — كميات أوامر أمازون المباعة بانتظار المخزون", lines });
    if (!c.ok || !c.id) throw new Error(c.error ?? "create failed");
    const p = await confirmStockTransferAction(c.id);
    if (!p.ok) throw new Error(p.error ?? "confirm failed");
    console.log(`transfer ${c.number} posted, ${lines.length} lines`);
  }));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
