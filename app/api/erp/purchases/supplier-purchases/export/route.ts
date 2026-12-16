import { requireErpModule } from "@/lib/erp/org";
import { orgFiscalYearStartISO } from "@/lib/erp/fiscal";
import { withOrgScope } from "@/lib/db-scope";
import { supplierPurchasesReport } from "@/lib/erp/supplier-purchases-report";
import { xlsxResponse } from "@/lib/erp/xlsx";

export const runtime = "nodejs";
const r2 = (n: number) => Math.round(n * 100) / 100;

/** Excel export of purchases per supplier (ordered / received / remaining / landed costs). */
export async function GET(req: Request) {
  const { orgId } = await requireErpModule("purchases.view");
  const p = new URL(req.url).searchParams;
  const now = new Date();
  const from = p.get("from") || (await orgFiscalYearStartISO(orgId, now));
  const to = p.get("to") || now.toISOString().slice(0, 10);
  const q = p.get("q") ?? "";

  return withOrgScope(orgId, false, async () => {
    const { rows, totals } = await supplierPurchasesReport(orgId, from, to, q);
    return xlsxResponse({
      sheet: "مشتريات الموردين",
      filename: `supplier-purchases-${from}_${to}`,
      headers: ["الكود", "المورد", "الأوامر", "إجمالي المشتريات", "المستلم", "المتبقي", "تكلفة الاستيراد", "% الاستيراد", "التكلفة الإجمالية"],
      rows: rows.map((r) => [r.code, r.name, r.orders, r2(r.ordered), r2(r.received), r2(r.remaining), r2(r.landed), r2(r.landedPct), r2(r.cost)]),
      totalRow: ["", "الإجمالي", totals.orders, r2(totals.ordered), r2(totals.received), r2(totals.remaining), r2(totals.landed), r2(totals.landedPct), r2(totals.cost)],
      colWidths: [12, 28, 10, 18, 18, 18, 18, 12, 18],
    });
  });
}
