/**
 * One-off backfill: run the document cycle (delivery note → confirm → invoice → post) for
 * marketplace orders that were imported while the platform's auto mode stopped at "order",
 * so they sit CONFIRMED with no delivery or invoice. Same `fulfillOrder` the sync and the
 * «تنفيذ الدورة» button use — documents are dated with the order's own date.
 *
 * Oldest order first, so a stock shortfall lands on the newest orders. A short order is
 * parked as a DRAFT delivery marked «بانتظار توفّر المخزون» (the automatic-sync behaviour),
 * which the next sync resumes once stock arrives — nothing goes negative.
 *
 *   DATABASE_URL=… npx tsx --tsconfig tsconfig.script.json \
 *     scripts/fulfill-confirmed-marketplace-orders.ts <orgId> <userId> [AMAZON] [--apply]
 *
 * Without --apply it only lists what it would run.
 */
import { and, asc, eq } from "drizzle-orm";
import { db } from "@/lib/db";
import { withOrgScope, withPlatformScope } from "@/lib/db-scope";
import { salesOrders, users } from "@/db/schema";
import { runWithErpContext } from "@/lib/erp/erp-context";
import { getMemberAccess } from "@/lib/erp/auth-guard";
import { fulfillOrder } from "@/lib/erp/fulfillment";
import type { SessionUser } from "@/lib/session";

async function main() {
  const [orgId, userId, channelArg] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
  const apply = process.argv.includes("--apply");
  const channel = channelArg || "AMAZON";
  if (!orgId || !userId) { console.error("usage: <orgId> <userId> [channel] [--apply]"); process.exit(2); }

  const access = await withPlatformScope(async () => {
    const [u] = await db.select().from(users).where(eq(users.id, userId)).limit(1);
    if (!u) throw new Error("user not found");
    return getMemberAccess(orgId, { id: u.id, role: u.role } as SessionUser);
  });
  if (!access.role || !access.permissions.has("sales.confirm")) throw new Error("user cannot confirm sales in this org");
  const ctx = { userId, orgId, role: access.role, permissions: new Set<string>(access.permissions) };

  const orders = await withOrgScope(orgId, false, () => db
    .select({ id: salesOrders.id, number: salesOrders.number, date: salesOrders.date, ext: salesOrders.externalOrderId })
    .from(salesOrders)
    .where(and(eq(salesOrders.organizationId, orgId), eq(salesOrders.channel, channel), eq(salesOrders.status, "CONFIRMED")))
    .orderBy(asc(salesOrders.date), asc(salesOrders.number)));
  console.log(`${orders.length} CONFIRMED ${channel} orders${apply ? "" : " (dry run — pass --apply)"}`);
  if (!apply) { for (const o of orders.slice(0, 5)) console.log(" ", o.number, o.date.toISOString().slice(0, 10), o.ext); return; }

  const tally = { invoiced: 0, waiting: 0, failed: 0 };
  const waiting: string[] = [];
  const failed: string[] = [];
  for (const o of orders) {
    // One tenant transaction per order: a failure rolls back that order only.
    const r = await runWithErpContext(ctx, () => withOrgScope(orgId, false, () => fulfillOrder(orgId, o.id, { mode: "invoice", draftOnShort: true })))
      .catch((e: unknown) => ({ ok: false as const, error: e instanceof Error ? e.message : String(e) }));
    if (r.ok && r.drafted) { tally.waiting++; waiting.push(`${o.number} ${o.ext}: ${r.shortReason}`); }
    else if (r.ok) tally.invoiced++;
    else { tally.failed++; failed.push(`${o.number} ${o.ext}: ${r.error}`); }
  }
  console.log(JSON.stringify(tally));
  if (waiting.length) console.log("WAITING FOR STOCK:\n" + waiting.join("\n"));
  if (failed.length) console.log("FAILED:\n" + failed.join("\n"));
}
main().then(() => process.exit(0), (e) => { console.error(e); process.exit(1); });
