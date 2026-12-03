"use client";

import { useMemo, useState, useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "@/lib/i18n/toast";
import { createSalesReturnAction, createDeliveryReturnAction } from "@/app/actions/erp/sales-returns";
import { createPurchaseReturnAction, createReceiptReturnAction } from "@/app/actions/erp/purchase-returns";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export type ReturnLine = { itemId: string; code: string; name: string; invoiced: number; returned: number; remaining: number; unitPrice: number };

const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const round2 = (n: number) => Math.round(n * 100) / 100;

export function InvoiceReturnForm({
  type, invoiceId, invoiceNumber, backHref, lines,
}: {
  type: "sales" | "purchase" | "receipt" | "delivery";
  invoiceId: string;
  invoiceNumber: string;
  backHref: string;
  lines: ReturnLine[];
}) {
  const t = useT();
  const docLabel = type === "receipt" ? t("إذن استلام") : type === "delivery" ? t("إذن صرف") : t("فاتورة");
  const qtyLabel = type === "receipt" ? t("المستلم") : type === "delivery" ? t("المُسلّم") : t("المفوتر");
  const salesSide = type === "sales" || type === "delivery";
  const router = useRouter();
  const [pending, start] = useTransition();
  const today = new Date().toISOString().slice(0, 10);
  const [date, setDate] = useState(today);
  const [qtys, setQtys] = useState<Record<string, string>>(Object.fromEntries(lines.map((l) => [l.itemId, ""])));

  const total = useMemo(
    () => round2(lines.reduce((s, l) => s + (Number(qtys[l.itemId]) || 0) * l.unitPrice, 0)),
    [qtys, lines],
  );

  const submit = () => {
    const picks = lines
      .map((l) => ({ itemId: l.itemId, quantity: Number(qtys[l.itemId]) || 0, unitPrice: l.unitPrice }))
      .filter((p) => p.quantity > 0);
    if (picks.length === 0) return toast.error("حدّد كمية مرتجعة لبند واحد على الأقل");
    if (lines.some((l) => (Number(qtys[l.itemId]) || 0) > l.remaining + 1e-6)) return toast.error("الكمية المرتجعة أكبر من المتبقّي");
    start(async () => {
      const r = type === "sales" ? await createSalesReturnAction({ salesInvoiceId: invoiceId, date, lines: picks })
        : type === "delivery" ? await createDeliveryReturnAction({ deliveryNoteId: invoiceId, date, lines: picks })
        : type === "receipt" ? await createReceiptReturnAction({ goodsReceiptId: invoiceId, date, lines: picks })
        : await createPurchaseReturnAction({ purchaseInvoiceId: invoiceId, date, lines: picks });
      if (r.ok) {
        toast.success("تم حفظ المرتجع (مسودة) — أكّده");
        router.push(`/${salesSide ? "sales" : "purchases"}/returns/${r.id}`);
        router.refresh();
      } else toast.error(r.error ?? t("تعذّر حفظ المرتجع"));
    });
  };

  return (
    <Card>
      <CardHeader data-page-actions="" className="sticky top-16 z-20 rounded-t-xl border-b bg-card/95 py-3 backdrop-blur print:static [&>div]:flex-wrap [&_button]:max-w-full [&_button]:whitespace-normal">
        <div className="flex w-full items-center justify-between gap-3">
          <CardTitle>{t("مرتجع من")} {docLabel} {invoiceNumber}</CardTitle>
          <div className="flex gap-2">
            <Button size="sm" onClick={submit} disabled={pending}>{pending && <Loader2 className="size-4 animate-spin" />}{t("حفظ المرتجع")}</Button>
            <Button variant="outline" size="sm" onClick={() => router.push(backHref)}>{t("إلغاء")}</Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-2"><Label>{t("تاريخ المرتجع")}</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        </div>

        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-start">{t("الصنف")}</TableHead>
                <TableHead className="w-24 text-start">{qtyLabel}</TableHead>
                <TableHead className="w-24 text-start">{t("المرتجع سابقاً")}</TableHead>
                <TableHead className="w-24 text-start">{t("المتبقّي")}</TableHead>
                <TableHead className="w-28 text-start">{type === "delivery" ? t("التكلفة") : t("السعر")}</TableHead>
                <TableHead className="w-32 text-start">{t("كمية المرتجع")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {lines.map((l) => (
                <TableRow key={l.itemId}>
                  <TableCell className="max-w-[22rem] whitespace-normal"><div dir="ltr" className="line-clamp-2 text-start leading-snug" title={l.name}>{t(l.name)}</div><div className="mt-0.5 font-mono text-xs text-muted-foreground">{l.code}</div></TableCell>
                  <TableCell>{qtyf(l.invoiced)}</TableCell>
                  <TableCell className="text-muted-foreground">{qtyf(l.returned)}</TableCell>
                  <TableCell className={l.remaining > 0 ? "font-medium" : "text-muted-foreground"}>{qtyf(l.remaining)}</TableCell>
                  <TableCell>{fmt(l.unitPrice)}</TableCell>
                  <TableCell>
                    <Input type="number" step="1" min="0" max={l.remaining} disabled={l.remaining <= 0}
                      value={qtys[l.itemId] ?? ""} onChange={(e) => setQtys((p) => ({ ...p, [l.itemId]: e.target.value.replace(/[^\d]/g, "") }))} />
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>

        <div className="flex justify-end text-sm">
          <div className="text-base font-bold text-primary">{type === "delivery" ? t("قيمة المرتجع بالتكلفة:") : t("إجمالي المرتجع (قبل الضريبة):")} {fmt(total)}</div>
        </div>
      </CardContent>
    </Card>
  );
}
