import { aliasedTable, asc, desc, eq } from "drizzle-orm";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { itemComponents, stockAssemblies, items, warehouses } from "@/db/schema";
import { ErpPageHeader } from "@/components/erp/page-header";
import { BundlesManager } from "@/components/erp/bundles-manager";

const dt = (d: unknown) => new Date(d as string).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });

export default async function BundlesPage() {
  const t = await getT();
  return loadErpPage("inventory.view", async ({ orgId, can }) => {
    const canManage = can("inventory.create");

    const p = aliasedTable(items, "p");
    const c = aliasedTable(items, "c");

    const [bomRows, whList, asmRows] = await Promise.all([
      db.select({ parentItemId: itemComponents.parentItemId, parentName: p.nameAr, parentCode: p.code, componentItemId: itemComponents.componentItemId, compName: c.nameAr, compCode: c.code, quantity: itemComponents.quantity })
        .from(itemComponents)
        .innerJoin(p, eq(p.id, itemComponents.parentItemId))
        .innerJoin(c, eq(c.id, itemComponents.componentItemId))
        .where(eq(itemComponents.organizationId, orgId))
        .orderBy(asc(p.nameAr)),
      db.select({ id: warehouses.id, name: warehouses.nameAr })
        .from(warehouses).where(eq(warehouses.organizationId, orgId)).orderBy(asc(warehouses.nameAr)),
      db.select({ number: stockAssemblies.number, status: stockAssemblies.status, date: stockAssemblies.date, quantity: stockAssemblies.quantity, totalCost: stockAssemblies.totalCost, kit: items.nameAr, warehouse: warehouses.nameAr })
        .from(stockAssemblies)
        .leftJoin(items, eq(items.id, stockAssemblies.kitItemId))
        .leftJoin(warehouses, eq(warehouses.id, stockAssemblies.warehouseId))
        .where(eq(stockAssemblies.organizationId, orgId))
        .orderBy(desc(stockAssemblies.createdAt)).limit(15),
    ]);

    // Group BOM rows by parent.
    const bundleMap = new Map<string, { parentItemId: string; name: string; code: string | null; components: { id: string; name: string | null; code: string | null; quantity: number }[] }>();
    for (const r of bomRows) {
      let b = bundleMap.get(r.parentItemId);
      if (!b) { b = { parentItemId: r.parentItemId, name: r.parentName ?? "", code: r.parentCode, components: [] }; bundleMap.set(r.parentItemId, b); }
      b.components.push({ id: r.componentItemId, name: r.compName, code: r.compCode, quantity: Number(r.quantity) });
    }

    const bundles = [...bundleMap.values()];
    const assemblies = asmRows.map((a) => ({ number: a.number, status: a.status, date: dt(a.date), quantity: Number(a.quantity), totalCost: Number(a.totalCost), kit: a.kit ?? "—", warehouse: a.warehouse ?? "—" }));

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="Boxes" title={t("الحزم والمجموعات")} subtitle={t("عرّف مكوّنات الحزمة وجمّعها إلى مخزون قابل للبيع")} />
        <BundlesManager bundles={bundles} warehouses={whList} assemblies={assemblies} canManage={canManage} />
      </div>
    );
  });
}
