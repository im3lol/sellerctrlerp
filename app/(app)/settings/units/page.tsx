import { listUnitsOfMeasureAction } from "@/app/actions/erp/units-of-measure";
import { ErpPageHeader } from "@/components/erp/page-header";
import { UnitsOfMeasureManager } from "@/components/erp/units-of-measure-manager";
import { getT } from "@/lib/i18n/server";
import { loadErpPage } from "@/lib/erp/org";

export default async function UnitsOfMeasurePage() {
  const t = await getT();

  return loadErpPage("inventory.view", async ({ can }) => {
    const result = await listUnitsOfMeasureAction();
    const units = result.ok ? result.units ?? [] : [];

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="Ruler"
          title={t("وحدات القياس")}
          subtitle={t("الوحدات بتتربط بالصنف من صفحة الصنف (وحدات الصنف) مع عدد القطع في كل وحدة — مثلاً علبة = 12 قطعة. المخزون دايماً بيتحسب بالوحدة الأساسية.")}
          backHref="/settings"
        />
        <UnitsOfMeasureManager units={units} canManage={can("inventory.edit")} />
      </div>
    );
  });
}
