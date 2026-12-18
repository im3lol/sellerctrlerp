
import { getLocale } from "@/lib/i18n/server";
import { notFound } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, asc, eq, inArray } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { stockTransfers, stockTransferLines, items, warehouses, itemCodes } from "@/db/schema";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { StockRowActions } from "@/components/erp/stock-row-actions";
import { BarcodePrintButton } from "@/components/erp/barcode-print-button";
import { DocChatter } from "@/components/erp/doc-chatter";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";
import { getDocumentAudit } from "@/lib/erp/audit";
import { docNumberParam } from "@/lib/erp/doc-route";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";

const q = (v: string | number | null) => Number(v ?? 0).toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const dt = (d: Date, locale: import("@/lib/i18n").Locale) => new Date(d).toLocaleDateString(locale === "en" ? "en-GB" : "ar-EG-u-nu-latn", { year: "numeric", month: "2-digit", day: "2-digit" });

export default async function TransferDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const locale = await getLocale();
  const raw = (await params).number;
  return loadErpPage("inventory.view", async ({ orgId, can }) => {
    const number = await docNumberParam(raw, orgId, stockTransfers,
      { id: stockTransfers.id, number: stockTransfers.number, organizationId: stockTransfers.organizationId }, "/inventory/transfers");
    const canManage = can("inventory.create");

    const [tr] = await db.select().from(stockTransfers)
      .where(and(eq(stockTransfers.number, number), eq(stockTransfers.organizationId, orgId))).limit(1);
    if (!tr) notFound();
    const audit = await getDocumentAudit(orgId, tr.id);


    const fromWh = alias(warehouses, "from_wh");
    const toWh = alias(warehouses, "to_wh");
    const lines = await db
      .select({
        id: stockTransferLines.id,
        itemCode: items.code,
        itemName: items.nameAr,
        from: fromWh.nameAr,
        to: toWh.nameAr,
        quantity: stockTransferLines.quantity,
      })
      .from(stockTransferLines)
      .leftJoin(items, eq(items.id, stockTransferLines.itemId))
      .leftJoin(fromWh, eq(fromWh.id, stockTransferLines.fromWarehouseId))
      .leftJoin(toWh, eq(toWh.id, stockTransferLines.toWarehouseId))
      .where(eq(stockTransferLines.stockTransferId, tr.id))
      .orderBy(asc(items.code));

    const lineItemIds = lines.map((l) => l.id).filter(Boolean) as string[];
    const barcodeRows = lineItemIds.length
      ? await db.select({ itemId: itemCodes.itemId, barcode: itemCodes.code }).from(itemCodes).where(and(eq(itemCodes.organizationId, orgId), inArray(itemCodes.itemId, lineItemIds), eq(itemCodes.isPrimary, true)))
      : [];
    const barcodeMap = Object.fromEntries(barcodeRows.map((r) => [r.itemId, r.barcode]));

    // Map transfer lines: use itemId from stockTransferLines
    const transferBarcodeItems = await (async () => {
      const fullLines = await db
        .select({ itemId: stockTransferLines.itemId, quantity: stockTransferLines.quantity, itemCode: items.code, itemName: items.nameAr })
        .from(stockTransferLines)
        .leftJoin(items, eq(items.id, stockTransferLines.itemId))
        .where(eq(stockTransferLines.stockTransferId, tr.id));
      return fullLines
        .filter((l) => l.itemId && barcodeMap[l.itemId])
        .map((l) => ({ barcode: barcodeMap[l.itemId!]!, itemCode: l.itemCode ?? "", itemName: l.itemName ?? "", quantity: Math.max(1, Math.round(Number(l.quantity ?? 1))) }));
    })();

    const isDraft = tr.status === "DRAFT";

    return (
      <div className="space-y-6">
        <ErpPageHeader
          icon="ArrowLeftRight"
          title={fill(t("تحويل مخزني {0}"), [tr.number])}
          subtitle={tr.notes ?? t("نقل بين المستودعات")}
          backHref="/inventory/transfers"
          action={
            <div className="flex gap-2">
              <PrintDocLink href={`/erp/inventory/transfers/${encodeURIComponent(tr.number)}/print`} />
              <BarcodePrintButton items={transferBarcodeItems} printPageHref={`/barcodes/transfer/${tr.id}`} />
              {((canManage && isDraft) || (tr.status === "POSTED" && can("inventory.confirm"))) && <StockRowActions docId={tr.id} docNumber={tr.number} type="transfer" status={tr.status} canManage={canManage} canCancel={can("inventory.confirm")} dest={isDraft ? "/inventory/transfers" : undefined} />}
            </div>
          }
        />

        <Card>
          <CardHeader><CardTitle>{t("بيانات التحويل")}</CardTitle></CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-4 text-sm">
            <div><div className="text-muted-foreground">{t("الرقم")}</div><div className="font-mono font-medium">{tr.number}</div></div>
            <div><div className="text-muted-foreground">{t("التاريخ")}</div><div className="font-medium">{dt(tr.date, locale)}</div></div>
            <div><div className="text-muted-foreground">{t("ملاحظات")}</div><div className="font-medium">{tr.notes ?? "—"}</div></div>
            <div><div className="text-muted-foreground">{t("الحالة")}</div><Badge variant={tr.status === "POSTED" ? "default" : tr.status === "CANCELLED" ? "destructive" : "secondary"}>{tr.status === "POSTED" ? t("مرحّل") : tr.status === "CANCELLED" ? t("ملغي") : t("مسودة")}</Badge></div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>{t("الأصناف")}</CardTitle>
            <CardDescription>{isDraft ? t("لم تُرحّل بعد — أكّد التحويل لتنفيذ النقل المخزني.") : t("تم النقل المخزني.")}</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="text-start">{t("الصنف")}</TableHead>
                  <TableHead className="text-start">{t("من مستودع")}</TableHead>
                  <TableHead className="text-start">{t("إلى مستودع")}</TableHead>
                  <TableHead className="text-start">{t("الكمية")}</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                <PaginatedTableRows rows={lines.map((l) => (
                  <TableRow key={l.id}>
                    <TableCell className="max-w-[320px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={l.itemName ?? undefined}><span className="font-mono text-xs text-muted-foreground">{l.itemCode}</span> {l.itemName}</div></TableCell>
                    <TableCell>{l.from ?? "—"}</TableCell>
                    <TableCell>{l.to ?? "—"}</TableCell>
                    <TableCell>{q(l.quantity)}</TableCell>
                  </TableRow>
                ))} />
              </TableBody>
            </Table>
          </CardContent>
        </Card>

        <DocChatter kind="STOCK_TRANSFER" entityId={tr.id} entityNumber={tr.number} audit={audit} />
      </div>
    );
  });
}
