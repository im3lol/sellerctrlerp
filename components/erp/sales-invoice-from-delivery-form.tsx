"use client";

import { useMemo, useState, useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "@/lib/i18n/toast";
import { convertDeliveryToInvoiceAction, getDeliveryInvoicePreviewAction, type DeliveryInvoicePreview } from "@/app/actions/erp/deliveries";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CellCombobox } from "@/components/erp/cell-combobox";
import { selectCls } from "@/lib/utils";

type Customer = { id: string; nameAr: string; code?: string | null };
type BillableDelivery = { id: string; number: string; customerId: string | null; dateLabel: string };
type CurrencyOption = { code: string; nameAr: string; isBase: boolean; exchangeRate: string };

const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });

export function SalesInvoiceFromDeliveryForm({
  orgName, customers, deliveries, currencies, latestRates,
}: {
  orgName: string;
  customers: Customer[];
  deliveries: BillableDelivery[];
  currencies: CurrencyOption[];
  latestRates: Record<string, number>;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [loading, startLoad] = useTransition();
  const today = new Date().toISOString().slice(0, 10);

  const [customerId, setCustomerId] = useState("");
  const [date, setDate] = useState(today);
  const [notes, setNotes] = useState("");
  const [deliveryId, setDeliveryId] = useState("");
  const [preview, setPreview] = useState<DeliveryInvoicePreview | null>(null);

  const baseCurrency = currencies.find((c) => c.isBase);
  const foreignCurrencies = currencies.filter((c) => !c.isBase);
  const [currencyCode, setCurrencyCode] = useState(baseCurrency?.code ?? "EGP");
  const [exchangeRate, setExchangeRate] = useState<string>(String(latestRates[currencyCode] ?? 1));

  const onCurrencyChange = (code: string) => {
    setCurrencyCode(code);
    const cur = currencies.find((c) => c.code === code);
    setExchangeRate(cur?.isBase ? "1" : (latestRates[code] ? String(latestRates[code]) : (cur?.exchangeRate ?? "")));
  };

  const customerDeliveries = useMemo(() => deliveries.filter((d) => d.customerId === customerId), [deliveries, customerId]);
  const customerOptions = useMemo(() => customers.map((c) => ({ id: c.id, label: t(c.nameAr), hint: c.code ?? undefined })), [customers, t]);
  const customerLabelById = useMemo(() => new Map(customerOptions.map((o) => [o.id, o.label])), [customerOptions]);

  const onCustomer = (id: string) => { setCustomerId(id); setDeliveryId(""); setPreview(null); };

  const recall = (id: string) => {
    setDeliveryId(id);
    setPreview(null);
    if (!id) return;
    startLoad(async () => {
      const r = await getDeliveryInvoicePreviewAction(id);
      if (!r.ok || !r.preview) { toast.error(r.error ?? t("تعذّر استدعاء التسليم")); return; }
      if (r.preview.lines.length === 0) { toast.message("لا توجد كميات قابلة للفوترة في هذا التسليم"); return; }
      setPreview(r.preview);
    });
  };

  const isForeign = currencyCode !== (baseCurrency?.code ?? "EGP");
  const rate = parseFloat(exchangeRate) || 1;
  // For foreign currency: foreign display = base ÷ rate
  const foreignTotal = preview && isForeign ? preview.total / rate : null;

  const submit = () => {
    if (!customerId) return toast.error("اختر العميل");
    if (!deliveryId) return toast.error("استدعِ إذن صرف أولاً");
    if (!preview || preview.lines.length === 0) return toast.error("لا توجد بنود للفوترة");
    if (isForeign && (!exchangeRate || rate <= 0)) return toast.error("أدخل سعر الصرف");
    start(async () => {
      const r = await convertDeliveryToInvoiceAction(
        deliveryId, date, notes || undefined,
        currencyCode, isForeign ? rate : undefined,
      );
      if (r.ok) {
        toast.success("تم حفظ الفاتورة (مسودة) — أكّدها لاعتمادها");
        router.push(r.invoiceId ? `/sales/invoices/${r.invoiceId}` : "/sales/invoices");
        router.refresh();
      } else toast.error(r.error ?? t("تعذّر الحفظ"));
    });
  };

  return (
    <Card>
      <CardHeader data-page-actions="" className="sticky top-16 z-20 rounded-t-xl border-b bg-card/95 py-3 backdrop-blur print:static [&>div]:flex-wrap [&_button]:max-w-full [&_button]:whitespace-normal">
        <div className="flex w-full items-center justify-between gap-3">
          <CardTitle>{t("بيانات فاتورة البيع")}</CardTitle>
          <div className="flex gap-2">
            <Button size="sm" onClick={submit} disabled={pending || !preview}>{pending && <Loader2 className="size-4 animate-spin" />}{t("حفظ الفاتورة")}</Button>
            <Button variant="outline" size="sm" onClick={() => router.push("/sales/invoices")}>{t("إلغاء")}</Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label>{t("الشركة")}</Label>
            <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm font-medium">{orgName}</div>
          </div>
          <div className="space-y-2">
            <Label>{t("العميل")}</Label>
            <CellCombobox
              selectedLabel={customerLabelById.get(customerId) ?? ""}
              options={customerOptions}
              onSelect={(id) => onCustomer(id)}
              placeholder={t("ابحث عن العميل…")}
            />
          </div>
          <div className="space-y-2"><Label>{t("تاريخ الفاتورة")}</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        </div>

        {/* Currency row — only show when there are active non-base currencies configured */}
        {foreignCurrencies.length > 0 && (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-3 rounded-xl border border-dashed bg-muted/20 p-3">
            <div className="space-y-2">
              <Label>{t("عملة الفاتورة")}</Label>
              <select className={selectCls} value={currencyCode} onChange={(e) => onCurrencyChange(e.target.value)}>
                {currencies.map((c) => (
                  <option key={c.code} value={c.code}>{c.code} — {t(c.nameAr)}{c.isBase ? t(" (أساسية)") : ""}</option>
                ))}
              </select>
            </div>
            {isForeign && (
              <div className="space-y-2">
                <Label>{fill(t("سعر الصرف (1 {0} = ؟ {1})"), [currencyCode, baseCurrency?.code ?? "EGP"])}</Label>
                <Input
                  type="number"
                  min="0.000001"
                  step="0.000001"
                  value={exchangeRate}
                  onChange={(e) => setExchangeRate(e.target.value)}
                  placeholder={t("مثال: 3.75")}
                />
              </div>
            )}
            {isForeign && foreignTotal !== null && (
              <div className="flex flex-col justify-end text-sm text-muted-foreground">
                <span>{t("إجمالي بالعملة الأجنبية:")}</span>
                <span className="text-base font-semibold text-foreground">{fmt(foreignTotal)} {currencyCode}</span>
                <span className="text-xs">{t("(الأستاذ يُسجَّل بـ")} {baseCurrency?.code ?? "EGP"})</span>
              </div>
            )}
          </div>
        )}

        <div className="grid gap-4 rounded-xl border bg-muted/30 p-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{t("استدعاء إذن صرف")}</Label>
            <select className={selectCls} value={deliveryId} disabled={!customerId || loading} onChange={(e) => recall(e.target.value)}>
              <option value="">{customerId ? t("— اختر إذن صرف —") : t("اختر العميل أولاً")}</option>
              {customerDeliveries.map((d) => <option key={d.id} value={d.id}>{d.number} — {d.dateLabel}</option>)}
            </select>
          </div>
          <div className="flex items-end text-sm text-muted-foreground">
            {loading ? <span className="flex items-center gap-2"><Loader2 className="size-4 animate-spin" />{t("جارٍ تحميل بنود التسليم…")}</span>
              : customerId && customerDeliveries.length === 0 ? t("لا توجد إذون صرف مؤكَّدة غير مفوترة لهذا العميل.")
              : t("تنزل أصناف التسليم وأسعارها من أمر البيع في الجدول.")}
          </div>
        </div>

        <div className="rounded-xl border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="text-start">{t("المنتج")}</TableHead>
                <TableHead className="w-24 text-start">{t("الكمية")}</TableHead>
                <TableHead className="w-28 text-start">{t("السعر")}</TableHead>
                <TableHead className="w-28 text-start">{t("الخصم")}</TableHead>
                <TableHead className="w-28 text-start">{t("الضريبة")}</TableHead>
                <TableHead className="w-28 text-start">{t("الإجمالي")}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {!preview ? (
                <TableRow><TableCell colSpan={6} className="py-10 text-center text-muted-foreground">{t("اختر العميل ثم استدعِ إذن صرف لعرض البنود.")}</TableCell></TableRow>
              ) : preview.lines.map((l) => (
                <TableRow key={l.itemId}>
                  <TableCell className="max-w-[22rem] whitespace-normal">
                    <div dir="ltr" className="line-clamp-2 text-start leading-snug" title={l.name}>{t(l.name)}</div>
                    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 font-mono text-xs text-muted-foreground">
                      <span>{l.code}</span>
                      {l.marketplaceCode && <span dir="ltr">{preview.channel === "AMAZON" ? "ASIN" : t("كود نون")}: {l.marketplaceCode}</span>}
                    </div>
                  </TableCell>
                  <TableCell>{qtyf(l.quantity)}</TableCell>
                  <TableCell>{fmt(l.unitPrice)}</TableCell>
                  <TableCell>{fmt(l.discountAmount)}</TableCell>
                  <TableCell>{fmt(l.taxAmount)}</TableCell>
                  <TableCell className="font-medium">{fmt(l.totalAmount)}</TableCell>
                </TableRow>
              ))}
            </TableBody>
            {preview && (
              <TableFooter>
                <TableRow className="font-bold"><TableCell colSpan={5}>{t("الإجمالي")}</TableCell><TableCell>{fmt(preview.total)}</TableCell></TableRow>
              </TableFooter>
            )}
          </Table>
        </div>

        {preview && (
          <div className="flex flex-col items-end gap-1 text-sm">
            <div>{t("الإجمالي الفرعي:")} <span className="font-medium">{fmt(preview.subtotal)}</span></div>
            <div>{t("الخصم:")} <span className="font-medium">{fmt(preview.discount)}</span></div>
            <div>{t("الضريبة:")} <span className="font-medium">{fmt(preview.tax)}</span></div>
            {preview.shipping > 0 && <div>{t("الشحن:")} <span className="font-medium">{fmt(preview.shipping)}</span></div>}
            <div className="text-base font-bold text-primary">
              {fill(t("الإجمالي: {0} {1}"), [fmt(preview.total), baseCurrency?.code ?? "EGP"])}
              {isForeign && foreignTotal !== null && (
                <span className="ms-2 text-sm font-normal text-muted-foreground">
                  = {fmt(foreignTotal)} {currencyCode}
                </span>
              )}
            </div>
          </div>
        )}

        <div className="space-y-2"><Label>{t("ملاحظات")}</Label><Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t("اختياري")} /></div>
      </CardContent>
    </Card>
  );
}
