import Link from "next/link";
import { fill } from "@/lib/i18n";
import type { Locale } from "@/lib/i18n";
import { getLocale, getT } from "@/lib/i18n/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { notFound } from "next/navigation";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { fixedAssets, assetDepreciationLines, accounts } from "@/db/schema";
import { ErpPageHeader } from "@/components/erp/page-header";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Icon } from "@/components/icon";
import { AssetDisposeForm } from "@/components/erp/asset-dispose-form";
import { AssetActions } from "@/components/erp/asset-actions";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";

const fmt = (n: number | string) =>
  Number(n).toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const dt = (d: Date, locale: Locale) => new Date(d).toLocaleDateString(locale === "en" ? "en-GB" : "ar-EG-u-nu-latn");

const CATEGORIES: Record<string, string> = {
  BUILDING: "مباني", VEHICLE: "مركبات", EQUIPMENT: "معدات",
  FURNITURE: "أثاث", IT: "تقنية المعلومات", OTHER: "أخرى",
};
const STATUS: Record<string, string> = {
  ACTIVE: "نشط", FULLY_DEPRECIATED: "مكتمل الإهلاك", DISPOSED: "مُستبعَد", CANCELLED: "ملغي",
};

type Params = { params: Promise<{ id: string }> };

export default async function AssetDetailPage({ params }: Params) {
  const t = await getT();
  const locale = await getLocale();
  return loadErpPage("accounting.view", async ({ orgId, can }) => {
    const { id } = await params;

    const [asset] = await db
      .select({
        asset: fixedAssets,
        glAsset: accounts,
      })
      .from(fixedAssets)
      .leftJoin(accounts, eq(accounts.id, fixedAssets.glAssetAccountId))
      .where(and(eq(fixedAssets.id, id), eq(fixedAssets.organizationId, orgId)));
    if (!asset) notFound();

    const a = asset.asset;

    // Cash/bank leaves — where the sale proceeds landed. Restricted to 1101/1102 so
    // the picker cannot offer receivables (1103) or inventory (1104).
    const cashAccounts = a.status === "DISPOSED" ? [] : (await db
      .select({ id: accounts.id, code: accounts.code, nameAr: accounts.nameAr })
      .from(accounts)
      .where(and(
        eq(accounts.organizationId, orgId),
        eq(accounts.isLeaf, true),
        eq(accounts.type, "ASSET"),
        sql`(${accounts.code} LIKE '1101%' OR ${accounts.code} LIKE '1102%')`,
      ))
      .orderBy(asc(accounts.code))
    ).map((c) => ({ id: c.id, label: `${c.code} — ${t(c.nameAr)}` }));

    const deprecLines = await db
      .select()
      .from(assetDepreciationLines)
      .where(and(eq(assetDepreciationLines.assetId, id), eq(assetDepreciationLines.organizationId, orgId)))
      .orderBy(asc(assetDepreciationLines.periodYear), asc(assetDepreciationLines.periodMonth));

    const annualDeprec = (Number(a.purchaseCost) - Number(a.salvageValue)) / a.usefulLifeYears;
    const monthlyDeprec = annualDeprec / 12;
    const pct = Number(a.purchaseCost) > 0
      ? Math.round((Number(a.accumulatedDepreciation) / Number(a.purchaseCost)) * 100)
      : 0;

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="Building2"
          title={a.nameAr}
          subtitle={`${a.code} · ${t(CATEGORIES[a.category] ?? a.category)}`}
          backHref="/accounting/assets"
          action={<div className="flex gap-2"><PrintDocLink href={`/erp/accounting/assets/${id}/print`} />{can("accounting.post") && <AssetActions id={id} status={a.status} hasDepreciation={deprecLines.length > 0} />}</div>}
        />

        {/* Summary tiles */}
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-4">
          {[
            { label: "تكلفة الشراء",         value: fmt(a.purchaseCost) },
            { label: "الإهلاك المتراكم",     value: `${fmt(a.accumulatedDepreciation)} (${pct}%)` },
            { label: "القيمة الدفترية الصافية", value: fmt(a.netBookValue) },
            { label: "الإهلاك الشهري",       value: fmt(monthlyDeprec) },
          ].map((it, i) => (
            <div key={i} className="rounded-xl border bg-card p-4 shadow-sm">
              <p className="text-xs text-muted-foreground">{t(it.label)}</p>
              <p className="mt-1 text-xl font-bold tabular-nums">{it.value}</p>
            </div>
          ))}
        </div>

        <div className="grid gap-6 lg:grid-cols-2">
          {/* Details */}
          <Card>
            <CardHeader><CardTitle className="text-base">{t("بيانات الأصل")}</CardTitle></CardHeader>
            <CardContent className="space-y-3 text-sm">
              {[
                ["الحالة",          STATUS[a.status] ?? a.status],
                ["تاريخ الشراء",    dt(a.purchaseDate, locale)],
                ["العمر الإنتاجي",  fill(t("{0} سنة"), [a.usefulLifeYears])],
                ["القيمة التخريدية", fmt(a.salvageValue)],
                ["الإهلاك السنوي",  fmt(annualDeprec)],
                ...(a.disposalDate ? [["تاريخ الاستبعاد", dt(a.disposalDate, locale)]] : []),
                ...(a.disposalProceeds ? [["متحصّلات الاستبعاد", fmt(a.disposalProceeds)]] : []),
              ].map(([k, v]) => (
                <div key={k} className="flex justify-between border-b pb-1 last:border-0">
                  <span className="text-muted-foreground">{k}</span>
                  <span className="font-medium">{v}</span>
                </div>
              ))}
              {a.notes && <p className="rounded-lg bg-muted/30 p-2 text-muted-foreground">{a.notes}</p>}
            </CardContent>
          </Card>

          {/* Dispose — needs accounting.post, since it writes the disposal entry. */}
          {can("accounting.post") && a.status !== "DISPOSED" && a.status !== "CANCELLED" && (
            <AssetDisposeForm assetId={id} assetName={a.nameAr} cashAccounts={cashAccounts} />
          )}
        </div>

        {/* Depreciation lines */}
        <Card>
          <CardHeader><CardTitle className="text-base">{t("سجل الإهلاك (")}{deprecLines.length} {t("فترة)")}</CardTitle></CardHeader>
          <CardContent>
            {deprecLines.length === 0 ? (
              <div className="rounded-xl border border-dashed py-8 text-center text-sm text-muted-foreground">
                {t("لم يُرحَّل إهلاك بعد. استخدم صفحة «ترحيل إهلاك» لتسجيل الإهلاك الشهري.")}
              </div>
            ) : (
              <div className="overflow-hidden rounded-xl border">
                <table className="w-full text-sm">
                  <thead className="bg-muted/30 text-xs text-muted-foreground">
                    <tr className="[&>th]:p-2.5 [&>th]:text-start">
                      <th>{t("الفترة")}</th>
                      <th className="text-end">{t("المبلغ")}</th>
                      <th className="text-center">{t("قيد محاسبي")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deprecLines.map((l) => (
                      <tr key={l.id} className="border-t [&>td]:p-2.5">
                        <td>{l.periodYear}/{String(l.periodMonth).padStart(2, "0")}</td>
                        <td className="text-end tabular-nums">{fmt(l.amount)}</td>
                        <td className="text-center text-xs text-muted-foreground">
                          {l.journalEntryId ? (
                            <Link href={`/accounting/journal`} className="text-primary hover:underline">
                              <Icon name="Check" className="size-3.5 inline" />
                            </Link>
                          ) : "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot className="border-t bg-muted/20 font-semibold">
                    <tr className="[&>td]:p-2.5">
                      <td>{t("الإجمالي")}</td>
                      <td className="text-end tabular-nums">{fmt(deprecLines.reduce((s, l) => s + Number(l.amount), 0))}</td>
                      <td />
                    </tr>
                  </tfoot>
                </table>
              </div>
            )}
          </CardContent>
        </Card>
      </div>
    );
  });
}
