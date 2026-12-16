import { sql } from "drizzle-orm";
import { db } from "@/lib/db";

/**
 * Purchases per supplier for a period (purchase-order date), in base currency, net of VAT:
 * what was ordered, what arrived, what is still due, and the landed (import) costs the
 * posted vouchers spread onto those orders' receipts.
 *
 * - Ordered/received/remaining value each line at its own net unit cost
 *   ((line total − line VAT) ÷ qty), so the three always add up: ordered = received + remaining
 *   for open orders.
 * - A CLOSED order expects nothing more, so its unreceived quantity counts as nothing remaining
 *   (it still counts in "ordered").
 * - Landed costs: POSTED vouchers only, attributed through receipt → purchase order → supplier
 *   (the goods supplier, not the forwarder the voucher is billed by).
 *
 * Run inside the caller's org scope (loadErpPage / withOrgScope).
 */
export const REPORT_PO_STATUSES = ["CONFIRMED", "PARTIALLY_RECEIVED", "RECEIVED", "INVOICED", "CLOSED"] as const;

export type SupplierPurchaseRow = {
  id: string;
  code: string | null;
  name: string;
  orders: number;
  ordered: number;
  received: number;
  remaining: number;
  landed: number;
  /** received + landed — what the goods that arrived actually cost. */
  cost: number;
  /** landed ÷ received, as a percentage (0 when nothing was received). */
  landedPct: number;
};

export type SupplierPurchaseTotals = Omit<SupplierPurchaseRow, "id" | "code" | "name" | "orders" | "landedPct"> & { orders: number; landedPct: number };

export async function supplierPurchasesReport(orgId: string, from: string, to: string, search = "") {
  const fromD = new Date(from);
  const toD = new Date(to + "T23:59:59");
  const statuses = sql.join(REPORT_PO_STATUSES.map((s) => sql`${s}`), sql`, `);

  const base = await db.execute<{ id: string; code: string | null; name: string; orders: string; ordered: string; received: string; remaining: string }>(sql`
    select s."id", s."code", s."name_ar" as "name",
      count(distinct po."id") as "orders",
      coalesce(sum(l."total_amount" - l."tax_amount"), 0) as "ordered",
      coalesce(sum(case when l."quantity" > 0
        then least(l."received_qty", l."quantity") * (l."total_amount" - l."tax_amount") / l."quantity" else 0 end), 0) as "received",
      coalesce(sum(case when po."status" <> 'CLOSED' and l."quantity" > 0
        then greatest(l."quantity" - l."received_qty", 0) * (l."total_amount" - l."tax_amount") / l."quantity" else 0 end), 0) as "remaining"
    from "purchase_orders" po
    join "purchase_order_lines" l on l."purchase_order_id" = po."id"
    join "suppliers" s on s."id" = po."supplier_id"
    where po."organization_id" = ${orgId}
      and po."status" in (${statuses})
      and po."date" >= ${fromD} and po."date" <= ${toD}
    group by s."id", s."code", s."name_ar"
  `);

  const landed = await db.execute<{ supplier_id: string; landed: string }>(sql`
    select po."supplier_id", coalesce(sum(vl."allocated_amount"), 0) as "landed"
    from "landed_cost_voucher_lines" vl
    join "landed_cost_vouchers" v on v."id" = vl."voucher_id" and v."status" = 'POSTED'
    join "purchase_receipts" r on r."id" = vl."purchase_receipt_id"
    join "purchase_orders" po on po."id" = r."purchase_order_id"
    where po."organization_id" = ${orgId}
      and po."status" in (${statuses})
      and po."date" >= ${fromD} and po."date" <= ${toD}
    group by po."supplier_id"
  `);
  const landedBy = new Map(landed.rows.map((r) => [r.supplier_id, Number(r.landed)]));

  const q = search.trim().toLowerCase();
  const rows: SupplierPurchaseRow[] = base.rows
    .map((r) => {
      const received = Number(r.received);
      const l = landedBy.get(r.id) ?? 0;
      return {
        id: r.id, code: r.code, name: r.name,
        orders: Number(r.orders),
        ordered: Number(r.ordered),
        received,
        remaining: Number(r.remaining),
        landed: l,
        cost: received + l,
        landedPct: received > 0 ? (l / received) * 100 : 0,
      };
    })
    .filter((r) => !q || r.code?.toLowerCase().includes(q) || r.name?.toLowerCase().includes(q))
    .sort((a, b) => b.ordered - a.ordered);

  const sum = (k: "orders" | "ordered" | "received" | "remaining" | "landed" | "cost") => rows.reduce((s, r) => s + r[k], 0);
  const totals: SupplierPurchaseTotals = {
    orders: sum("orders"), ordered: sum("ordered"), received: sum("received"), remaining: sum("remaining"),
    landed: sum("landed"), cost: sum("cost"),
    landedPct: sum("received") > 0 ? (sum("landed") / sum("received")) * 100 : 0,
  };
  return { rows, totals };
}
