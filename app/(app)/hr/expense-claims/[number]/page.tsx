import { notFound } from "next/navigation";
import { fill } from "@/lib/i18n";
import { getT } from "@/lib/i18n/server";
import { and, eq } from "drizzle-orm";
import { loadErpPage } from "@/lib/erp/org";
import { db } from "@/lib/db";
import { expenseClaims, expenseClaimLines, accounts } from "@/db/schema";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ErpPageHeader } from "@/components/erp/page-header";
import { ExpenseClaimRowActions } from "@/components/erp/expense-claim-row-actions";
import { PrintDocLink } from "@/components/erp/print/print-doc-link";
import { docNumberParam } from "@/lib/erp/doc-route";
import { getEntityApproval } from "@/lib/erp/approvals";
import { requireUser } from "@/lib/session";
import { ApprovalBanner } from "@/components/erp/approval-banner";

const dt = (d: unknown) => new Date(d as string).toLocaleDateString("en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });
const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default async function ExpenseClaimDetailPage({ params }: { params: Promise<{ number: string }> }) {
  const t = await getT();
  const raw = (await params).number;
  return loadErpPage("accounting.view", async ({ orgId, role, can }) => {
    const number = await docNumberParam(raw, orgId, expenseClaims,
      { id: expenseClaims.id, number: expenseClaims.number, organizationId: expenseClaims.organizationId }, "/hr/expense-claims");
    const [claim] = await db.select({ id: expenseClaims.id, number: expenseClaims.number, date: expenseClaims.date, employee: expenseClaims.employeeName, status: expenseClaims.status, notes: expenseClaims.notes, cashName: accounts.nameAr })
      .from(expenseClaims).leftJoin(accounts, eq(accounts.id, expenseClaims.cashAccountId))
      .where(and(eq(expenseClaims.number, number), eq(expenseClaims.organizationId, orgId))).limit(1);
    if (!claim) notFound();

    const lines = await db.select({ acc: accounts.nameAr, code: accounts.code, amount: expenseClaimLines.amount, description: expenseClaimLines.description })
      .from(expenseClaimLines).innerJoin(accounts, eq(accounts.id, expenseClaimLines.expenseAccountId))
      .where(eq(expenseClaimLines.claimId, claim.id));
    const total = lines.reduce((s, l) => s + Number(l.amount), 0);
    const [approval, me] = await Promise.all([getEntityApproval(orgId, claim.id), requireUser()]);

    return (
      <div className="space-y-6">
        <ErpPageHeader icon="ReceiptText" title={fill(t("مطالبة {0}"), [claim.number])} subtitle={fill(t("{0} · {1} · التعويض من {2}"), [claim.employee, dt(claim.date), claim.cashName ?? "—"])} backHref="/hr/expense-claims"
          action={
            <div className="flex gap-2">
              <PrintDocLink href={`/erp/hr/expense-claims/${encodeURIComponent(claim.number)}/print`} />
              <ExpenseClaimRowActions id={claim.id} status={claim.status} canManage={can("accounting.post")} />
            </div>
          } />
        <ApprovalBanner approval={approval} canDecide={can("approvals.decide")} currentUserId={me.id}
          isAdmin={role === "admin" || role === "super_admin"} />
        <Card>
          <CardHeader className="flex-row items-center justify-between"><CardTitle>{t("بنود المصروف")}</CardTitle><Badge variant={claim.status === "APPROVED" ? "default" : claim.status === "CANCELLED" ? "destructive" : "secondary"}>{claim.status === "APPROVED" ? t("معتمد") : claim.status === "CANCELLED" ? t("ملغي") : t("مسودة")}</Badge></CardHeader>
          <CardContent>
            <Table>
              <TableHeader><TableRow><TableHead className="text-start">{t("البند")}</TableHead><TableHead className="text-start">{t("وصف")}</TableHead><TableHead className="text-end">{t("المبلغ")}</TableHead></TableRow></TableHeader>
              <TableBody>
                {lines.map((l, i) => (
                  <TableRow key={i}>
                    <TableCell><span className="font-mono text-xs text-muted-foreground">{l.code}</span> {l.acc}</TableCell>
                    <TableCell className="max-w-[320px] truncate text-sm text-muted-foreground" title={l.description ?? undefined}>{t(l.description ?? "—")}</TableCell>
                    <TableCell className="text-end tabular-nums font-medium">{fmt(Number(l.amount))}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
            <div className="mt-4 flex justify-end text-base font-bold text-primary">{t("الإجمالي:")} {fmt(total)}</div>
            {claim.notes && <p className="mt-3 text-sm text-muted-foreground">{t("ملاحظات:")} {claim.notes}</p>}
          </CardContent>
        </Card>
      </div>
    );
  });
}
