"use client";

import { useMemo, useRef, useState, useTransition } from "react";
import { useT } from "@/lib/i18n/client";
import { fill } from "@/lib/i18n";
import { useRouter } from "next/navigation";
import { Loader2 } from "lucide-react";
import { toast } from "@/lib/i18n/toast";
import { createReceiptFromOrderAction, updateReceiptDraftAction, getReceivableLinesForOrdersAction, type ReceivableLine, type ReceiptDraftInitial } from "@/app/actions/erp/goods-receipts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CellCombobox } from "@/components/erp/cell-combobox";
import { ItemThumb } from "@/components/erp/item-thumb";
import { PaginatedTableRows } from "@/components/erp/paginated-table-rows";
import { selectCls } from "@/lib/utils";
import { displayQuantity, fromBaseQuantity } from "@/lib/erp/item-units";

type Supplier = { id: string; nameAr: string };
type Warehouse = { id: string; nameAr: string };
// notes usually carry the marketplace order number, which is how people tell orders apart.
type OpenOrder = { id: string; number: string; supplierId: string | null; dateLabel: string; notes?: string | null; remainingQty?: number; amountLabel?: string };
// One row per (order, item): the same item can be open on two orders received together.
type Line = Omit<ReceivableLine, "received"> & { key: string; orderId: string; warehouseId: string; received: string; rejected: string; batchNo: string; expiryDate: string; shippingPerUnit: number; selected: boolean; receivedBefore: number; whManual?: boolean };

const qtyf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 4 });
const unitQtyf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 2 });
const receiptQtyDisplay = (base: number, line: Pick<ReceivableLine, "uomFactor" | "uomLabel" | "baseUomLabel">) => {
  const display = displayQuantity(base, line.uomFactor, line.uomLabel, line.baseUomLabel);
  if (!display.secondary) return qtyf(base);
  return `${unitQtyf(fromBaseQuantity(base, Number(line.uomFactor)))} ${display.primaryLabel} (${display.secondary})`;
};
const addDays = (iso: string, days: number) => { const d = new Date(iso); d.setDate(d.getDate() + days); return d.toISOString().slice(0, 10); };
const lineKey = (orderId: string, itemId: string) => `${orderId}|${itemId}`;

/** Header checkbox for a list: ticked when every row is, half-ticked when some are. */
function SelectAllBox({ total, selected, label, disabled, onChange }: { total: number; selected: number; label: string; disabled?: boolean; onChange: (on: boolean) => void }) {
  return (
    <input type="checkbox" className="size-4 cursor-pointer disabled:cursor-default" aria-label={label} title={label}
      disabled={disabled || total === 0} checked={total > 0 && selected === total}
      ref={(el) => { if (el) el.indeterminate = selected > 0 && selected < total; }}
      onChange={(e) => onChange(e.target.checked)} />
  );
}

export function GoodsReceiptForm({
  orgName, suppliers, warehouses, openOrders, preset, initial, backHref = "/purchases/receipts",
}: {
  orgName: string;
  suppliers: Supplier[];
  warehouses: Warehouse[];
  openOrders: OpenOrder[];
  preset?: { orderId: string; supplierId: string; lines: ReceivableLine[]; defaultWarehouseId: string };
  initial?: ReceiptDraftInitial;
  backHref?: string;
}) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const [loading, startLoad] = useTransition();
  const today = new Date().toISOString().slice(0, 10);

  const [supplierId, setSupplierId] = useState(initial?.supplierId ?? preset?.supplierId ?? "");
  const [date, setDate] = useState(initial?.date ?? today);
  // Several orders can arrive in one delivery: tick them all and receive them in one go.
  const startOrders = initial ? [initial.orderId] : preset ? [preset.orderId] : [];
  const [orderIds, setOrderIdsState] = useState<string[]>(startOrders);
  const orderIdsRef = useRef<string[]>(startOrders);
  const setOrderIds = (ids: string[]) => { orderIdsRef.current = ids; setOrderIdsState(ids); };
  const requestVersion = useRef(0);
  const [notes, setNotes] = useState(initial?.notes ?? "");
  const [lineFilter, setLineFilter] = useState("");
  const [lines, setLines] = useState<Line[]>(() => (preset?.lines ?? []).map(l => {
    const saved = initial?.lines.find(p => p.itemId === l.itemId);
    // A saved draft keeps its own picks; a fresh receipt starts with every open line ticked.
    const orderId = initial?.orderId ?? preset!.orderId;
    return { ...l, key: lineKey(orderId, l.itemId), orderId, receivedBefore: l.received, selected: initial ? !!saved : l.remaining > 0,
      warehouseId: saved?.warehouseId ?? (warehouses.some(w => w.id === preset?.defaultWarehouseId) ? preset!.defaultWarehouseId : warehouses[0]?.id ?? ""),
      received: String(saved?.quantity ?? l.remaining), rejected: String(saved?.rejectedQty ?? 0),
      batchNo: saved?.batchNo ?? "", expiryDate: saved?.expiryDate ?? (l.isPerishable && l.shelfLifeDays ? addDays(initial?.date ?? today, l.shelfLifeDays) : ""),
      shippingPerUnit: saved?.shippingPerUnit ?? l.poShippingPerUnit,
    };
  }));

  // One receiving warehouse for the whole delivery. Picking it moves every line except the
  // ones changed by hand; orders added later land there too. Blank keeps each order's own.
  const [receiveWh, setReceiveWh] = useState("");
  const receiveWhRef = useRef("");
  const applyReceiveWh = (id: string) => {
    receiveWhRef.current = id;
    setReceiveWh(id);
    if (id) setLines((ls) => ls.map((l) => (l.whManual ? l : { ...l, warehouseId: id })));
  };

  // The page lists open orders oldest first, so the table follows the order they were placed.
  const supplierOrders = useMemo(() => openOrders.filter((o) => o.supplierId === supplierId), [openOrders, supplierId]);
  const orderById = useMemo(() => new Map(openOrders.map((o, i) => [o.id, { ...o, rank: i }])), [openOrders]);
  const supplierOptions = useMemo(() => suppliers.map((s) => ({ id: s.id, label: t(s.nameAr) })), [suppliers, t]);
  const [orderFilter, setOrderFilter] = useState("");
  const visibleOrders = useMemo(() => {
    const q = orderFilter.trim().toLowerCase();
    return q ? supplierOrders.filter((o) => `${o.number} ${o.notes ?? ""} ${o.dateLabel}`.toLowerCase().includes(q)) : supplierOrders;
  }, [supplierOrders, orderFilter]);
  const supplierLabelById = useMemo(() => new Map(supplierOptions.map((o) => [o.id, o.label])), [supplierOptions]);

  const onSupplier = (id: string) => { ++requestVersion.current; setSupplierId(id); setOrderIds([]); setLines([]); setLineFilter(""); setOrderFilter(""); };

  const toggleOrders = (ids: string[], on: boolean) => {
    if (!on) {
      const off = new Set(ids);
      setOrderIds(orderIdsRef.current.filter((x) => !off.has(x)));
      setLines((ls) => ls.filter((l) => !off.has(l.orderId)));
      return;
    }
    const fresh = ids.filter((id) => !orderIdsRef.current.includes(id));
    if (!fresh.length) return;
    setOrderIds([...orderIdsRef.current, ...fresh]);
    const version = requestVersion.current;
    startLoad(async () => {
      const res = await getReceivableLinesForOrdersAction(fresh);
      // A supplier change makes the whole answer stale; an untick drops just that order.
      if (version !== requestVersion.current) return;
      const failed: string[] = [], done: string[] = [];
      let firstError = "";
      const added: Line[] = [];
      type OrderResult = NonNullable<typeof res.results>[number];
      const results: OrderResult[] = res.results ?? fresh.map((orderId) => ({ orderId, error: res.error ?? "تعذّر استدعاء الأمر" }));
      for (const r of results) {
        if (!orderIdsRef.current.includes(r.orderId)) continue;
        if (!r.ok || !r.lines) { failed.push(r.orderId); firstError ||= r.error ?? "تعذّر استدعاء الأمر"; continue; }
        if (r.lines.length === 0) { done.push(r.orderId); continue; }
        const def = receiveWhRef.current || (warehouses.some(w => w.id === r.defaultWarehouseId) ? r.defaultWarehouseId! : warehouses[0]?.id ?? "");
        added.push(...r.lines.map((l) => ({
          ...l, key: lineKey(r.orderId, l.itemId), orderId: r.orderId, receivedBefore: l.received, selected: l.remaining > 0, warehouseId: def, received: String(l.remaining), rejected: "0",
          batchNo: "", expiryDate: l.isPerishable && l.shelfLifeDays ? addDays(date, l.shelfLifeDays) : "",
          shippingPerUnit: l.poShippingPerUnit,
        })));
      }
      const drop = new Set([...failed, ...done]);
      if (drop.size) setOrderIds(orderIdsRef.current.filter((x) => !drop.has(x)));
      if (failed.length) toast.error(t(firstError));
      if (done.length) toast.message("تم استلام كل أصناف هذا الأمر");
      const loaded = new Set(added.map((l) => l.orderId));
      const rank = (l: Line) => orderById.get(l.orderId)?.rank ?? 0;
      // Stable sort: lines keep the order's own sequence inside each order.
      setLines((ls) => [...ls.filter((l) => !loaded.has(l.orderId)), ...added].sort((a, b) => rank(a) - rank(b)));
    });
  };

  const setLine = (key: string, patch: Partial<Line>) =>
    setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const totalReceived = useMemo(() => lines.reduce((s, l) => s + (l.selected ? Number(l.received) || 0 : 0), 0), [lines]);
  const totalRejected = useMemo(() => lines.reduce((s, l) => s + (l.selected ? Number(l.rejected) || 0 : 0), 0), [lines]);


  const selectedLines = lines.filter(l => l.selected);
  const visibleLines = lines.filter(l => `${l.code} ${l.name}`.toLowerCase().includes(lineFilter.trim().toLowerCase()));

  const hasLotFields = lines.some(l => l.isPerishable || l.batchNo || l.expiryDate);
  const submit = () => {
    if (!date) return toast.error("تاريخ استلام غير صالح");
    if (!supplierId) return toast.error("اختر المورد");
    if (orderIds.length === 0) return toast.error("استدعِ أمر شراء أولاً");
    if (lines.length === 0) return toast.error("لا توجد أصناف للاستلام");
    if (selectedLines.some((l) => (Number(l.received) || 0) > l.remaining + 1e-6)) return toast.error("الكمية المستلمة أكبر من المتبقّي");
    if (selectedLines.some((l) => !l.warehouseId && (Number(l.received) || 0) > 0)) return toast.error("اختر مخزن الاستلام لكل بند مستلم");
    if (selectedLines.some((l) => l.isPerishable && (Number(l.received) || 0) > 0 && !l.expiryDate)) return toast.error("أدخل تاريخ الصلاحية للأصناف القابلة للانتهاء");
    if (selectedLines.some(l => !Number.isFinite(Number(l.received)) || Number(l.received) < 0 || !Number.isFinite(Number(l.rejected)) || Number(l.rejected) < 0)) return toast.error("كمية غير صالحة");
    const picksFor = (orderId: string) => selectedLines.filter((l) => l.orderId === orderId)
      .map((l) => ({ itemId: l.itemId, quantity: Number(l.received) || 0, rejectedQty: Number(l.rejected) || 0, warehouseId: l.warehouseId, batchNo: l.batchNo || null, expiryDate: l.expiryDate || null, shippingPerUnit: l.shippingPerUnit }))
      .filter((p) => p.quantity > 0 || p.rejectedQty > 0);
    const batches = [...orderIds].sort((a, b) => (orderById.get(a)?.rank ?? 0) - (orderById.get(b)?.rank ?? 0))
      .map((orderId) => ({ orderId, picks: picksFor(orderId) })).filter((b) => b.picks.length > 0);
    if (batches.length === 0) return toast.error("حدّد كمية مستلمة أو مرفوضة لبند واحد على الأقل");
    start(async () => {
      if (!initial && batches.length > 1) {
        // One draft receipt per order, saved in order. They stay drafts until confirmed,
        // so a failure part-way leaves nothing posted; say exactly what was saved.
        const saved: string[] = [];
        for (const b of batches) {
          const r = await createReceiptFromOrderAction(b.orderId, b.picks, date, notes);
          if (!r.ok) {
            const order = orderById.get(b.orderId)?.number ?? "";
            toast.error(saved.length
              ? fill(t("تم حفظ {0} وتعذّر حفظ استلام الأمر {1}: {2}"), [saved.join("، "), order, t(r.error ?? "تعذّر الحفظ")])
              : `${order}: ${t(r.error ?? "تعذّر الحفظ")}`);
            if (saved.length) { router.push("/purchases/receipts"); router.refresh(); }
            return;
          }
          if (r.number) saved.push(r.number);
        }
        toast.success(fill(t("تم حفظ {0} أذون استلام (مسودة): {1}"), [saved.length, saved.join("، ")]));
        router.push("/purchases/receipts");
        router.refresh();
        return;
      }
      const { orderId, picks } = batches[0];
      const r = initial
        ? await updateReceiptDraftAction(initial.id, { picks, date, notes, expectedUpdatedAt: initial.updatedAt })
        : await createReceiptFromOrderAction(orderId, picks, date, notes);
      if (r.ok) {
        toast.success(initial ? "تم حفظ تعديلات مسودة الاستلام" : "تم حفظ إذن الاستلام (مسودة) — أكّده لترحيله");
        router.push(r.number ? `/purchases/receipts/${encodeURIComponent(r.number)}` : "/purchases/receipts");
        router.refresh();
      } else toast.error(r.error ?? t("تعذّر الحفظ"));
    });
  };

  return (
    <Card>
      <CardHeader data-page-actions="" className="sticky top-16 z-20 rounded-t-xl border-b bg-card/95 py-3 backdrop-blur print:static [&>div]:flex-wrap [&_button]:max-w-full [&_button]:whitespace-normal">
        <div className="flex w-full items-center justify-between gap-3">
          <CardTitle>{t("بيانات إذن الاستلام")}</CardTitle>
          <div className="flex gap-2">
            <Button size="sm" onClick={submit} disabled={pending || loading || selectedLines.length === 0}>{pending && <Loader2 className="size-4 animate-spin" />}{t(initial ? "حفظ التعديلات" : "حفظ الاستلام")}</Button>
            <Button variant="outline" size="sm" onClick={() => router.push(backHref)}>{t("إلغاء")}</Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <fieldset disabled={pending} className="min-w-0 space-y-5" aria-label={t("بيانات إذن الاستلام")}>
        {/* Section 1 — البيانات */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label>{t("الشركة")}</Label>
            <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm font-medium">{orgName}</div>
          </div>
          <div className="space-y-2">
            <Label>{t("المورد")}</Label>
            {initial ? <Input value={supplierLabelById.get(supplierId) ?? ""} disabled /> : <CellCombobox
              selectedLabel={supplierLabelById.get(supplierId) ?? ""}
              options={supplierOptions}
              onSelect={(id) => onSupplier(id)}
              placeholder={t("ابحث عن المورد…")}
            />}
          </div>
          <div className="space-y-2"><Label htmlFor="receipt-date">{t("تاريخ الاستلام")}</Label><Input id="receipt-date" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
        </div>

        {/* The supplier's open orders, oldest first: tick every order that arrived. */}
        <section className="space-y-3 rounded-xl border bg-muted/30 p-4" aria-labelledby="receipt-orders-title">
          <div className="flex flex-wrap items-center gap-2">
            <h3 id="receipt-orders-title" className="me-auto text-sm font-medium">
              {t(initial ? "أمر الشراء" : "أوامر الشراء المستلمة")}
              {!initial && supplierOrders.length > 0 && <span className="ms-2 font-normal text-muted-foreground">{fill(t("محدّد {0} من {1}"), [orderIds.length, supplierOrders.length])}</span>}
            </h3>
            {loading && <span className="flex items-center gap-1.5 text-xs text-muted-foreground"><Loader2 className="size-3.5 animate-spin" />{t("جارٍ تحميل بنود الأمر…")}</span>}
            {!initial && supplierOrders.length > 5 && <Input className="h-8 w-full sm:w-64" aria-label={t("بحث أوامر الشراء")} placeholder={t("ابحث برقم الأمر أو الملاحظات…")} value={orderFilter} onChange={(e) => setOrderFilter(e.target.value)} />}
            {!initial && visibleOrders.length > 1 && <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => toggleOrders(visibleOrders.map((o) => o.id), true)}>{fill(t("اختيار الظاهرة ({0})"), [visibleOrders.length])}</Button>}
            {!initial && orderIds.length > 0 && <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={() => toggleOrders([...orderIds], false)}>{t("امسح الاختيار")}</Button>}
          </div>
          {!supplierId ? <p className="text-sm text-muted-foreground">{t("اختر المورد أولاً")}</p>
            : supplierOrders.length === 0 ? <p className="text-sm text-muted-foreground">{t("لا توجد أوامر شراء مفتوحة لهذا المورد.")}</p>
            : <div className="max-h-72 overflow-auto rounded-lg border bg-background">
              <table className="w-full text-sm">
                <thead className="sticky top-0 z-10 bg-muted/80 text-xs text-muted-foreground backdrop-blur">
                  <tr>
                    <th className="w-10 px-3 py-2">{initial ? <span className="sr-only">{t("اختيار")}</span> : <SelectAllBox total={visibleOrders.length} selected={visibleOrders.filter((o) => orderIds.includes(o.id)).length} label={t("تحديد الكل")} disabled={pending} onChange={(on) => toggleOrders(visibleOrders.map((o) => o.id), on)} />}</th>
                    <th className="px-3 py-2 text-start font-medium">{t("أمر الشراء")}</th>
                    <th className="hidden px-3 py-2 text-start font-medium sm:table-cell">{t("التاريخ")}</th>
                    <th className="hidden px-3 py-2 text-start font-medium sm:table-cell">{t("ملاحظات")}</th>
                    <th className="px-3 py-2 text-start font-medium">{t("المتبقّي")}</th>
                    <th className="hidden px-3 py-2 text-start font-medium sm:table-cell">{t("الإجمالي")}</th>
                  </tr>
                </thead>
                <tbody>
                  {visibleOrders.length === 0 && <tr><td colSpan={6} className="px-3 py-6 text-center text-muted-foreground">{t("لا توجد أوامر مطابقة للبحث")}</td></tr>}
                  {visibleOrders.map((o) => {
                    const on = orderIds.includes(o.id);
                    return (
                      <tr key={o.id} className={`border-t ${on ? "bg-primary/5" : "hover:bg-muted/40"}`}>
                        <td className="px-3 py-1.5"><input type="checkbox" id={`receipt-order-${o.id}`} className="size-4 cursor-pointer disabled:cursor-default" disabled={!!initial || pending} checked={on} onChange={(e) => toggleOrders([o.id], e.target.checked)} /></td>
                        <td className="whitespace-nowrap px-3 py-1.5"><label htmlFor={`receipt-order-${o.id}`} className="cursor-pointer font-mono font-medium">{o.number}</label>{o.notes && <div dir="auto" className="max-w-40 truncate text-xs text-muted-foreground sm:hidden">{o.notes}</div>}</td>
                        <td className="hidden whitespace-nowrap px-3 py-1.5 tabular-nums text-muted-foreground sm:table-cell">{o.dateLabel}</td>
                        <td className="hidden max-w-64 truncate px-3 py-1.5 text-xs tabular-nums sm:table-cell" dir="auto" title={o.notes ?? ""}>{o.notes || <span className="text-muted-foreground">—</span>}</td>
                        <td className="whitespace-nowrap px-3 py-1.5 tabular-nums">{o.remainingQty != null ? qtyf(o.remainingQty) : "—"}</td>
                        <td className="hidden whitespace-nowrap px-3 py-1.5 tabular-nums text-muted-foreground sm:table-cell">{o.amountLabel ?? "—"}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>}
          {!initial && supplierOrders.length > 0 && <p className="text-xs text-muted-foreground">{t("أصناف الأوامر المحدّدة تنزل في جدول واحد من الأقدم للأحدث، وعند الحفظ يُنشأ إذن استلام لكل أمر.")}</p>}
        </section>

        <div className="grid gap-4 sm:grid-cols-3">
          <div className="space-y-2">
            <Label htmlFor="receipt-warehouse">{t("مخزن الاستلام")}</Label>
            <select id="receipt-warehouse" className={selectCls} value={receiveWh} onChange={(e) => applyReceiveWh(e.target.value)}>
              <option value="">{t("حسب أمر الشراء")}</option>
              {warehouses.map((w) => <option key={w.id} value={w.id}>{t(w.nameAr)}</option>)}
            </select>
            <p className="text-xs text-muted-foreground">{t("يُطبَّق على كل الأصناف، ما عدا ما غيّرته يدويًا في الجدول.")}</p>
          </div>
          <div className="space-y-2 sm:col-span-2"><Label htmlFor="receipt-notes">{t("ملاحظات")}</Label><Input id="receipt-notes" value={notes} onChange={e => setNotes(e.target.value)} maxLength={2000} /></div>
        </div>
        {lines.length > 0 && <div className="flex flex-wrap items-center gap-2">
          <Input className="max-w-sm" aria-label={t("بحث أصناف الاستلام")} placeholder={t("ابحث بكود الصنف أو اسمه…")} value={lineFilter} onChange={e => setLineFilter(e.target.value)} />
          <Button type="button" variant="outline" size="sm" onClick={() => { const ids = new Set(visibleLines.filter(l => l.remaining > 0).map(l => l.key)); setLines(current => current.map(l => ids.has(l.key) ? { ...l, selected: true } : l)); }}>{t("اختيار الأصناف الظاهرة")}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setLines(current => current.map(l => ({ ...l, selected: false })))}>{t("امسح الاختيار")}</Button>
          <span className="text-sm text-muted-foreground">{t("محدَّد")} {selectedLines.length} / {lines.length}</span>
          <p className="w-full text-xs text-muted-foreground">{t("كل الأصناف محدّدة للاستلام. ألغِ تحديد ما لم يصل وعدّل الكميات المستلمة. الباقي يظل مفتوحًا على أمر الشراء. الحفظ مسودة لا يؤثر على المخزون أو الحسابات حتى التأكيد.")}</p>
        </div>}
        {/* Table — بيانات الجدول */}
        <div className="rounded-xl border" data-receipt-entry="">
          <Table className={hasLotFields ? "min-w-[68rem]" : "min-w-[56rem]"}>
            <TableHeader>
              <TableRow>
                <TableHead className="w-12"><SelectAllBox total={visibleLines.filter((l) => l.remaining > 0).length} selected={visibleLines.filter((l) => l.remaining > 0 && l.selected).length} label={t("تحديد الكل")} disabled={pending || loading} onChange={(on) => { const keys = new Set(visibleLines.filter((l) => l.remaining > 0).map((l) => l.key)); setLines((cur) => cur.map((l) => (keys.has(l.key) ? { ...l, selected: on } : l))); }} /></TableHead>
                <TableHead className="w-14 text-start">{t("صورة")}</TableHead>
                <TableHead className="w-40 text-start sm:w-56">{t("المنتج")}</TableHead>
                <TableHead className="w-44 text-start">{t("مخزن الاستلام")}</TableHead>
                <TableHead className="w-24 text-start">{t("المتبقّي")}</TableHead>
                <TableHead className="w-28 text-start">{t("المخزون الحالي")}</TableHead>
                <TableHead className="w-28 text-start">{t("الكمية المستلمة")}</TableHead>
                <TableHead className="w-28 text-start">{t("الكمية المرفوضة")}</TableHead>
                {hasLotFields && <TableHead className="w-32 text-start">{t("رقم التشغيلة")}</TableHead>}
                {hasLotFields && <TableHead className="w-36 text-start">{t("تاريخ الصلاحية")}</TableHead>}
              </TableRow>
            </TableHeader>
            <TableBody>
              {visibleLines.length === 0 ? (
                <TableRow><TableCell colSpan={hasLotFields ? 10 : 8} className="py-10 text-center text-muted-foreground">{t(lines.length ? "لا توجد أصناف مطابقة للبحث" : "اختر المورد ثم استدعِ أمر شراء لعرض الأصناف.")}</TableCell></TableRow>
              ) : (
                <PaginatedTableRows key={`${lineFilter}|${orderIds.join(",")}`} rows={visibleLines.map((l) => (
                  <TableRow key={l.key} className={l.selected ? undefined : "bg-muted/20"}>
                    <TableCell><label className="-m-1 inline-flex cursor-pointer p-1"><input type="checkbox" disabled={pending || loading} className="size-4" aria-label={`${t("استلام الصنف")} ${l.code}`} checked={l.selected} onChange={e => setLine(l.key, { selected: e.target.checked })} /></label></TableCell>
                    <TableCell className="w-14"><ItemThumb src={l.image} className="size-14 bg-white" /></TableCell>
                    <TableCell className="w-40 min-w-40 max-w-40 whitespace-normal sm:w-56 sm:min-w-56 sm:max-w-80"><div dir="auto" className="max-w-32 text-start font-medium leading-relaxed [overflow-wrap:anywhere] sm:max-w-none" title={l.name}>{t(l.name)}</div><div className="mt-0.5 font-mono text-xs text-muted-foreground">{l.code}</div>{orderIds.length > 1 && <div className="mt-0.5 text-xs text-muted-foreground">{orderById.get(l.orderId)?.number}</div>}</TableCell>
                    <TableCell>
                      <select className={`${selectCls} min-w-36`} disabled={!l.selected || pending || loading} aria-label={`${t("مخزن الاستلام")} ${l.code}`} value={l.warehouseId} onChange={(e) => setLine(l.key, { warehouseId: e.target.value, whManual: true })}>
                        {warehouses.map((w) => <option key={w.id} value={w.id}>{t(w.nameAr)}</option>)}
                      </select>
                    </TableCell>
                    <TableCell className="font-medium">{receiptQtyDisplay(l.remaining, l)}<span className="mt-1 block text-xs font-normal text-muted-foreground">{t("المطلوب")}: {receiptQtyDisplay(l.ordered, l)}<br />{t("مُستلم سابقاً")}: {receiptQtyDisplay(l.receivedBefore, l)}</span></TableCell>
                    <TableCell className="tabular-nums text-muted-foreground">{qtyf(l.stockByWarehouse[l.warehouseId] ?? 0)}</TableCell>
                    <TableCell><Input className="w-20" aria-label={`${t("الكمية المستلمة")} ${l.code}`} disabled={!l.selected || pending || loading} type="number" step="0.0001" min="0" max={l.remaining} value={l.received} onChange={(e) => setLine(l.key, { received: e.target.value })} />{displayQuantity(Number(l.received) || 0, l.uomFactor, l.uomLabel, l.baseUomLabel).secondary && <span className="mt-1 block text-xs text-muted-foreground">= {unitQtyf(fromBaseQuantity(Number(l.received) || 0, Number(l.uomFactor)))} {l.uomLabel}</span>}</TableCell>
                    <TableCell><Input className="w-20" aria-label={`${t("الكمية المرفوضة")} ${l.code}`} disabled={!l.selected || pending || loading} type="number" step="0.0001" min="0" value={l.rejected} onChange={(e) => setLine(l.key, { rejected: e.target.value })} /></TableCell>
                    {hasLotFields && <TableCell>{l.isPerishable || l.batchNo ? <Input aria-label={`${t("رقم التشغيلة")} ${l.code}`} className="w-28" disabled={!l.selected || pending || loading} value={l.batchNo} onChange={(e) => setLine(l.key, { batchNo: e.target.value })} placeholder={t("اختياري")} /> : <span className="text-muted-foreground">—</span>}</TableCell>}
                    {hasLotFields && <TableCell>{l.isPerishable || l.expiryDate ? <Input aria-label={`${t("تاريخ الصلاحية")} ${l.code}`} className="w-32" disabled={!l.selected || pending || loading} type="date" value={l.expiryDate} onChange={(e) => setLine(l.key, { expiryDate: e.target.value })} /> : <span className="text-muted-foreground">—</span>}</TableCell>}
                  </TableRow>
                ))} />
              )}
            </TableBody>
          </Table>
        </div>

        {lines.length > 0 && (
          <>
            <p className="text-xs text-muted-foreground lg:hidden">{t("اسحب الجدول أفقيًا لعرض الكميات ومخزن الاستلام.")}</p>
            <p className="text-xs text-muted-foreground">
              {t("تكاليف الشحن والجمارك تُسجَّل بعد الاستلام من «المشتريات ← تكاليف الاستيراد»، وتُوزَّع هناك على هذا الإذن.")}
            </p>
            <div className="flex justify-end gap-6 text-sm">
              <div>{t("إجمالي المستلم:")} <span className="font-medium">{qtyf(totalReceived)}</span></div>
              <div>{t("إجمالي المرفوض:")} <span className="font-medium">{qtyf(totalRejected)}</span></div>
            </div>
          </>
        )}
        </fieldset>
      </CardContent>
    </Card>
  );
}
