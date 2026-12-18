"use client";

import { formatErpDate } from "@/lib/erp/dates";

import Link from "next/link";
import { useT } from "@/lib/i18n/client";
import { bulkMaterialRequestsAction } from "@/app/actions/erp/material-requests";
import { Badge } from "@/components/ui/badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BulkBar, SelectBox, useSelection } from "@/components/erp/bulk-select";
import { RequisitionRowActions } from "@/components/erp/requisition-row-actions";

type Row = { id: string; number: string; date: unknown; status: string; notes: string | null; requester: string | null; lineCount: number };

const dt = (d: unknown) => formatErpDate(d as string, "en-GB", { year: "numeric", month: "2-digit", day: "2-digit" });
const ST: Record<string, { label: string; variant: "default" | "secondary" | "outline" }> = {
  DRAFT: { label: "مسودة", variant: "secondary" }, APPROVED: { label: "معتمد", variant: "default" }, ORDERED: { label: "تم التحويل لأمر شراء", variant: "default" },
  CANCELLED: { label: "ملغي", variant: "outline" },
};

export function MaterialRequestsTable({ rows, canApprove, canCreate }: { rows: Row[]; canApprove: boolean; canCreate: boolean }) {
  const t = useT();
  const sel = useSelection();
  const ids = rows.map((r) => r.id);
  const showSelect = canApprove || canCreate;
  const ops = [
    ...(canApprove ? [{ op: "approve", label: "اعتماد", icon: "Check" } as const] : []),
    ...(canCreate ? [{ op: "delete", label: "حذف", icon: "Trash2", danger: true } as const] : []),
  ];

  return (
    <div>
      {showSelect && (
        <BulkBar ids={sel.ids} ops={ops} action={bulkMaterialRequestsAction} onDone={sel.clear} entity={t("طلب")} />
      )}
      <Table>
        <TableHeader>
          <TableRow>
            {showSelect && (
              <TableHead className="w-10">
                <SelectBox checked={sel.allOf(ids)} indeterminate={sel.someOf(ids)} onChange={() => sel.togglePage(ids)} label={t("تحديد الكل")} />
              </TableHead>
            )}
            <TableHead className="text-start">{t("الرقم")}</TableHead>
            <TableHead className="text-start">{t("التاريخ")}</TableHead>
            <TableHead className="text-start">{t("مقدّم الطلب")}</TableHead>
            <TableHead className="text-start">{t("البنود")}</TableHead>
            <TableHead className="text-start">{t("الحالة")}</TableHead>
            {showSelect && <TableHead className="text-start">{t("إجراءات")}</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r) => {
            const st = ST[r.status] ?? ST.DRAFT;
            const checked = sel.has(r.id);
            return (
              <TableRow key={r.id} data-state={checked ? "selected" : undefined}>
                {showSelect && (
                  <TableCell>
                    <SelectBox checked={checked} onChange={() => sel.toggle(r.id)} label={t("تحديد")} />
                  </TableCell>
                )}
                <TableCell><Link href={`/purchases/requisitions/${encodeURIComponent(r.number)}`} className="font-mono hover:text-primary">{r.number}</Link></TableCell>
                <TableCell>{dt(r.date)}</TableCell>
                <TableCell>{r.requester ?? "—"}</TableCell>
                <TableCell className="tabular-nums">{Number(r.lineCount)}</TableCell>
                <TableCell><Badge variant={st.variant}>{t(st.label)}</Badge></TableCell>
                {showSelect && <TableCell><RequisitionRowActions id={r.id} number={r.number} status={r.status} canManage={canCreate} canCancel={canApprove} /></TableCell>}
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </div>
  );
}
