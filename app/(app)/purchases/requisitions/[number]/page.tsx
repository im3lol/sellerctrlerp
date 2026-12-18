import { notFound } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, asc, eq, sql } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { materialRequests, materialRequestLines, items, users } from "@/db/schema";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { RequisitionRowActions } from "@/components/erp/requisition-row-actions";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";
import { docNumberParam } from "@/lib/erp/doc-route";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";

const dt = (d: unknown) => new Date(d as string).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });
const q = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });

export default async function RequisitionDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = (await params).number;
  return loadErpPage("purchases.view", async ({ orgId, can }) => {
    const number = await docNumberParam(raw, orgId, materialRequests,
      { id: materialRequests.id, number: materialRequests.number, organizationId: materialRequests.organizationId }, "/purchases/requisitions");
    const [mr] = await db.select({
      id: materialRequests.id, number: materialRequests.number, date: materialRequests.date, status: materialRequests.status,
      notes: materialRequests.notes, requester: users.name,
    }).from(materialRequests).leftJoin(users, sql`${users.id}::text = ${materialRequests.requestedBy}`)
      .where(and(eq(materialRequests.number, number), eq(materialRequests.organizationId, orgId))).limit(1);
    if (!mr) notFound();

    const lines = await db.select({ name: items.nameAr, code: items.code, quantity: materialRequestLines.quantity })
      .from(materialRequestLines).innerJoin(items, eq(items.id, materialRequestLines.itemId))
      .where(eq(materialRequestLines.materialRequestId, mr.id)).orderBy(asc(items.code));

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="ClipboardList" title={fill(t("طلب مواد {0}"), [mr.number])} subtitle={`${mr.requester ?? "—"} · ${dt(mr.date)}`} backHref="/purchases/requisitions"
          action={<div className="flex gap-2"><PrintDocLink href={`/purchases/requisitions/${encodeURIComponent(mr.number)}/print`} /><RequisitionRowActions id={mr.id} number={mr.number} status={mr.status} canManage={can("purchases.create")} canCancel={can("purchases.confirm")} /></div>} />
        <Card>
          <CardHeader className="flex-row items-center justify-between">
            <CardTitle>{t("البنود المطلوبة")}</CardTitle>
            <Badge variant={mr.status === "DRAFT" ? "secondary" : "default"}>
              {mr.status === "ORDERED" ? t("تم التحويل لأمر شراء") : mr.status === "APPROVED" ? t("معتمد") : mr.status === "CANCELLED" ? t("ملغي") : t("مسودة")}
            </Badge>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead className="text-start">{t("الصنف")}</TableHead><TableHead className="text-end">{t("الكمية")}</TableHead></TableRow></TableHeader>
              <TableBody>
                <PaginatedTableRows rows={lines.map((l, i) => (
                  <TableRow key={i}><TableCell className="max-w-[320px] whitespace-normal"><div className="line-clamp-2 leading-snug" title={l.name ?? undefined}><span className="font-mono text-xs text-muted-foreground">{l.code}</span> {t(l.name ?? "")}</div></TableCell><TableCell className="text-end tabular-nums">{q(Number(l.quantity))}</TableCell></TableRow>
                ))} />
              </TableBody>
            </Table>
            {mr.notes && <p className="mt-4 text-sm text-muted-foreground">{t("ملاحظات:")} {mr.notes}</p>}
          </CardContent>
        </Card>
      </div>
    );
  });
}
