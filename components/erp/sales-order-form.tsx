"use client";

import { useEffect, useMemo, useState, useTransition } from "react";
import { fill } from "@/lib/i18n";
import { useT } from "@/lib/i18n/client";
import { useRouter } from "next/navigation";
import { Plus, Trash2, Loader2 } from "lucide-react";
import { toast } from "@/lib/i18n/toast";
import { createSalesOrderAction, updateSalesOrderAction } from "@/app/actions/erp/sales-orders";
import { getItemWarehouseStockAction, getPasteWarehouseStocksAction, type WarehouseStock } from "@/app/actions/erp/stock";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { BarcodeScan } from "@/components/erp/barcode-scan";
import { ItemThumb } from "@/components/erp/item-thumb";
import { ItemPicker } from "@/components/erp/item-picker";
import { WarehousePicker } from "@/components/erp/warehouse-picker";
import { CellCombobox } from "@/components/erp/cell-combobox";
import { QuickCreateParty, type NewParty } from "@/components/erp/quick-create-party";
import { useLinePaste, LinePasteHint } from "@/components/erp/line-paste";
import { SortableLineRows } from "@/components/erp/sortable-line-rows";
import type { ItemSearchResult } from "@/app/actions/erp/item-search";
import { lineVat } from "@/lib/erp/vat";
import { selectCls } from "@/lib/utils";
import { getCustomerPricesAction } from "@/app/actions/erp/price-lists";

type Customer = { id: string; nameAr: string; code?: string | null };
type Item = { id: string; nameAr: string | null; sellPrice: string | null; code?: string | null; image?: string | null };
// `priceEdited` marks a price the user typed — the customer's price list never
// overwrites one of those, however the customer or the line changes afterwards.
type Line = { itemId: string; warehouseId: string; stock: WarehouseStock[]; quantity: number; unitPrice: number; discountAmount: number; priceEdited?: boolean };
// The line's row-editor id: purely client-side (React key + drag identity for
// SortableLineRows), regenerated on every load, never sent in the save payload.
type LineRow = Line & { id: string };
const newId = () => crypto.randomUUID();

const round2 = (n: number) => Math.round(n * 100) / 100;
const fmt = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const qtyf = (n: number) => n.toLocaleString("ar-EG-u-nu-latn", { maximumFractionDigits: 3 });
const newLine = (): LineRow => ({ id: newId(), itemId: "", warehouseId: "", stock: [], quantity: 1, unitPrice: 0, discountAmount: 0 });
// VAT is a single document-level choice, same as the purchase order and the quotation:
// one switch for the whole order instead of a «معفى» box on every line. It stays computed
// PER LINE internally because VAT is linear, so the stored line tax — and everything
// derived from it downstream — is unchanged. `applyVat=false` → tax 0.
const lineTax = (l: Line, vatRate: number, applyVat: boolean) =>
  (applyVat && vatRate > 0 ? lineVat(l.quantity, l.unitPrice, l.discountAmount, vatRate, false) : 0);
const lineTotal = (l: Line, vatRate: number, applyVat: boolean) =>
  round2(l.quantity * l.unitPrice - l.discountAmount + lineTax(l, vatRate, applyVat));

const CHANNELS: [string, string][] = [["MANUAL", "يدوي"], ["AMAZON", "أمازون"], ["NOON", "نون"]];

export type SalesOrderInitial = {
  id: string; number: string; customerId: string; date: string; dueDate: string; notes: string;
  channel: string; externalOrderId: string; shippingAmount: number;
  applyVat: boolean;
  lines: { itemId: string; warehouseId: string; quantity: number; unitPrice: number; discountAmount: number }[];
};

export function SalesOrderForm({ customers, items, orgName, vatRate, defaultCustomerId, channelCustomerId, initialLines, initial }: { customers: Customer[]; items: Item[]; orgName: string; vatRate: number; defaultCustomerId?: string; channelCustomerId?: Partial<Record<string, string>>; initialLines?: { itemId: string; quantity: number; unitPrice: number; discountAmount: number; taxAmount: number }[]; initial?: SalesOrderInitial }) {
  const t = useT();
  const router = useRouter();
  const [pending, start] = useTransition();
  const today = new Date().toISOString().slice(0, 10);
  const isEdit = !!initial?.id;
  const [customerId, setCustomerId] = useState(initial?.customerId ?? defaultCustomerId ?? "");
  const [date, setDate] = useState(initial?.date ?? today);
  const [dueDate, setDueDate] = useState(initial?.dueDate ?? "");
  const [notes, setNotes] = useState(initial?.notes ?? "");
  // Default: on when the org has a rate at all. Editing restores what the order stored.
  const [applyVat, setApplyVat] = useState(initial ? initial.applyVat : vatRate > 0);
  const [channel, setChannel] = useState(initial?.channel ?? "MANUAL");
  const [externalOrderId, setExternalOrderId] = useState(initial?.externalOrderId ?? "");
  const [shippingAmount, setShippingAmount] = useState(initial?.shippingAmount ?? 0);
  const [lines, setLines] = useState<LineRow[]>(
    initial?.lines?.length
      ? initial.lines.map((l) => ({ ...newLine(), itemId: l.itemId, warehouseId: l.warehouseId, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount }))
      : initialLines?.length
      ? initialLines.map((l) => ({ ...newLine(), itemId: l.itemId, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount }))
      : [newLine()],
  );
  // Keep an in-progress quantity as text so clearing the field does not immediately
  // render the numeric fallback (0) back into it before the next keystroke.
  const [quantityDrafts, setQuantityDrafts] = useState<Record<string, string>>({});
  const setLine = (i: number, patch: Partial<Line>) => setLines((ls) => ls.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));

  // Editing: load each seeded line's warehouse stock once so the warehouse picker shows
  // options + on-hand, keeping the stored warehouse selected.
  useEffect(() => {
    if (!isEdit) return;
    lines.forEach((l, i) => {
      if (!l.itemId) return;
      getItemWarehouseStockAction(l.itemId).then((r) => { if (r.ok && r.stock) setLine(i, { stock: r.stock }); });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Switching to a marketplace channel auto-selects its default customer (e.g. «أمازون مصر») if one exists.
  const onChannel = (c: string) => {
    setChannel(c);
    const cid = channelCustomerId?.[c];
    if (cid) setCustomerId(cid);
  };
  // Customers added from inside the order are not in the server-rendered prop, so they
  // live here until the next load merges them in from the database.
  const [newCustomers, setNewCustomers] = useState<Customer[]>([]);
  const [quickOpen, setQuickOpen] = useState(false);
  const [quickName, setQuickName] = useState("");
  const allCustomers = useMemo(() => [...customers, ...newCustomers], [customers, newCustomers]);
  const customerOptions = useMemo(() => allCustomers.map((c) => ({ id: c.id, label: t(c.nameAr), hint: c.code ?? undefined })), [allCustomers, t]);
  const customerLabelById = useMemo(() => new Map(customerOptions.map((o) => [o.id, o.label])), [customerOptions]);

  const normalizeQuantity = (value: string) => Math.max(0, Math.trunc(Number(value) || 0));
  const commitQuantity = (i: number, id: string) => {
    const value = quantityDrafts[id];
    if (value === undefined) return;
    setLine(i, { quantity: normalizeQuantity(value) });
    setQuantityDrafts((drafts) => {
      const { [id]: _removed, ...rest } = drafts;
      return rest;
    });
  };
  const clipboard = useLinePaste({ rows: lines, setRows: setLines, newRow: newLine, context: customerId,
    columns: [{ key: "itemId", kind: "item" }, { key: "quantity", kind: "number", integer: true }, { key: "unitPrice", kind: "number" }, { key: "discountAmount", kind: "number" }],
    apply: (row, values, item) => ({ ...row,
      ...(item ? { itemId: item.id, unitPrice: item.sellPrice, priceEdited: false, stock: [], warehouseId: "" } : {}),
      ...Object.fromEntries(Object.entries(values).filter(([key]) => key !== "itemId")),
      ...(typeof values.unitPrice === "number" ? { priceEdited: true } : {}),
    }),
    prepare: async (next, changed) => {
      const wanted = [...new Set(changed.map(i => next[i]).filter(l => l.itemId && !l.warehouseId).map(l => l.itemId))];
      const loaded = wanted.length ? await getPasteWarehouseStocksAction(wanted) : { ok: true, stocks: {} as Record<string, WarehouseStock[]> };
      if (!loaded.ok || !loaded.stocks) throw new Error("تعذّر تحميل أرصدة المستودعات");
      for (const i of changed) {
        const l = next[i];
        if (!l.itemId || l.warehouseId) continue;
        const stock = loaded.stocks[l.itemId];
        if (!stock) throw new Error("تعذّر تحميل أرصدة المستودعات");
        const stocked = stock.filter(s => s.qty > 0).sort((a, b) => b.qty - a.qty);
        next[i] = { ...l, stock, warehouseId: (stocked[0] ?? stock[0])?.warehouseId ?? "" };
      }
      if (customerId) {
        const r = await getCustomerPricesAction(customerId, changed.filter(i => next[i].itemId).map(i => ({ itemId: next[i].itemId, quantity: next[i].quantity })));
        if (!r.ok) throw new Error("تعذّر تحميل قائمة أسعار العميل");
        for (const i of changed) {
          const l = next[i], price = r.prices?.[l.itemId];
          if (price != null && !l.priceEdited) next[i] = { ...l, unitPrice: price };
        }
      }
      return next;
    },
  });

  // Which lines the customer's price list decided, so the screen can say where a price
  // came from — a number that changes on its own with no explanation is a support call.
  const [listPriced, setListPriced] = useState<Record<string, boolean>>({});

  /**
   * Ask the server for this customer's list prices and apply them. Only lines the list
   * actually covers move; everything else keeps the item's own price, and a price the
   * user typed by hand is never overwritten (`keepEdited`).
   */
  const applyListPrices = (cid: string, current: LineRow[]) => {
    const wanted = current.filter((l) => l.itemId).map((l) => ({ itemId: l.itemId, quantity: l.quantity }));
    if (!cid || !wanted.length) { setListPriced({}); return; }
    void getCustomerPricesAction(cid, wanted).then((r) => {
      if (!r.ok || !r.prices) return;
      const prices = r.prices;
      setListPriced(Object.fromEntries(Object.keys(prices).map((k) => [k, true])));
      setLines((ls) => ls.map((l) => {
        const p = prices[l.itemId];
        return p != null && !l.priceEdited ? { ...l, unitPrice: p } : l;
      }));
    });
  };

  const addLine = () => setLines((ls) => [...ls, newLine()]);
  const removeLine = (i: number) => setLines((ls) => (ls.length > 1 ? ls.filter((_, idx) => idx !== i) : ls));

  // On item select: set price, then load on-hand per warehouse and default to the most-stocked one.
  const pickItem = (i: number, item: ItemSearchResult) => {
    setLine(i, { itemId: item.id, unitPrice: Number(item.sellPrice) || 0, stock: [], warehouseId: "" });
    // The item's own price lands first; the customer's list overrides it if it covers
    // this item, so the line never sits empty while the request is in flight.
    applyListPrices(customerId, lines.map((l, k) => (k === i ? { ...l, itemId: item.id, unitPrice: Number(item.sellPrice) || 0 } : l)));
    getItemWarehouseStockAction(item.id).then((r) => {
      if (!r.ok || !r.stock) return;
      const stocked = r.stock.filter((s) => s.qty > 0).sort((a, b) => b.qty - a.qty);
      const def = (stocked[0] ?? r.stock[0])?.warehouseId ?? "";
      setLine(i, { stock: r.stock, warehouseId: def });
    });
  };

  // Scanning must land the line in the same state a manual pick does — price, warehouse
  // and per-warehouse stock — so it routes through pickItem rather than inserting a bare id.
  const addOrBumpItem = (item: ItemSearchResult) => {
    const idx = lines.findIndex((l) => l.itemId === item.id);
    if (idx >= 0) { setLine(idx, { quantity: lines[idx].quantity + 1 }); return; }
    const empty = lines.findIndex((l) => !l.itemId);
    if (empty >= 0) { pickItem(empty, item); return; }
    setLines((ls) => [...ls, newLine()]);
    pickItem(lines.length, item);
  };

  const itemById = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);

  const totals = useMemo(() => {
    const subtotal = round2(lines.reduce((s, l) => s + l.quantity * l.unitPrice, 0));
    const discount = round2(lines.reduce((s, l) => s + l.discountAmount, 0));
    const tax = round2(lines.reduce((s, l) => s + lineTax(l, vatRate, applyVat), 0));
    const qty = round2(lines.reduce((s, l) => s + (Number(l.quantity) || 0), 0));
    return { subtotal, discount, tax, qty, total: round2(subtotal - discount + tax + (Number(shippingAmount) || 0)) };
  }, [lines, vatRate, applyVat, shippingAmount]);

  const submit = () => {
    const normalizedLines = lines.map((l) => quantityDrafts[l.id] === undefined
      ? l
      : { ...l, quantity: normalizeQuantity(quantityDrafts[l.id]) });
    if (!customerId) return toast.error("اختر العميل");
    if (channel !== "MANUAL" && !externalOrderId.trim()) return toast.error("أدخل رقم الطلب");
    if (normalizedLines.some((l) => !l.itemId)) return toast.error("اختر الصنف في كل بند");
    start(async () => {
      const body = {
        customerId, date, dueDate: dueDate || undefined, notes,
        channel, externalOrderId: externalOrderId.trim() || undefined, shippingAmount: Number(shippingAmount) || 0,
        lines: normalizedLines.map((l) => ({ itemId: l.itemId, warehouseId: l.warehouseId || undefined, quantity: l.quantity, unitPrice: l.unitPrice, discountAmount: l.discountAmount, taxAmount: lineTax(l, vatRate, applyVat), exempt: false })),
      };
      const r = isEdit ? await updateSalesOrderAction(initial!.id, body) : await createSalesOrderAction(body);
      if (r.ok) {
        toast.success(isEdit ? t("تم حفظ التعديلات") : t("تم حفظ أمر البيع (مسودة) — أكّده"));
        if (r.warning) toast.warning(fill(t("تنبيه مخزون: {0}"), [r.warning]), { duration: 8000 });
        router.push(r.number ? `/sales/orders/${encodeURIComponent(r.number)}` : "/sales/orders"); router.refresh();
      }
      else toast.error(r.error ?? t("تعذّر الحفظ"));
    });
  };

  return (
    <Card>
      <CardHeader data-page-actions="" className="sticky top-16 z-20 rounded-t-xl border-b bg-card/95 py-3 backdrop-blur print:static [&>div]:flex-wrap [&_button]:max-w-full [&_button]:whitespace-normal">
        <div className="flex w-full items-center justify-between gap-3">
          <CardTitle>{t("بيانات أمر البيع")}</CardTitle>
          <div className="flex gap-2">
            <Button size="sm" onClick={submit} disabled={pending || clipboard.busy}>{pending && <Loader2 className="size-4 animate-spin" />}{isEdit ? t("حفظ التعديلات") : t("حفظ الأمر")}</Button>
            <Button variant="outline" size="sm" onClick={() => router.push(isEdit ? `/sales/orders/${initial!.id}` : "/sales/orders")}>{t("إلغاء")}</Button>
          </div>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-4">
          <div className="space-y-2">
            <Label>{t("الشركة")}</Label>
            <div className="flex h-9 items-center rounded-md border bg-muted/40 px-3 text-sm font-medium">{orgName}</div>
          </div>
          <div className="space-y-2">
            <Label>{t("العميل")}</Label>
            <CellCombobox
              selectedLabel={customerLabelById.get(customerId) ?? ""}
              options={customerOptions}
              onSelect={(id) => {
                setCustomerId(id);
                // Switching customer re-prices every line — that is the point of a list.
                applyListPrices(id, lines);
              }}
              placeholder={t("ابحث عن العميل…")}
              onCreate={(typed) => { setQuickName(typed); setQuickOpen(true); }}
              createLabel={t("إضافة عميل")}
            />
            <QuickCreateParty
              kind="customer"
              open={quickOpen}
              onOpenChange={setQuickOpen}
              initialName={quickName}
              onCreated={(p: NewParty) => { setNewCustomers((xs) => [...xs, p]); setCustomerId(p.id); }}
            />
          </div>
          <div className="space-y-2"><Label>{t("التاريخ")}</Label><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></div>
          <div className="space-y-2"><Label>{t("تاريخ التسليم")}</Label><Input type="date" value={dueDate} onChange={(e) => setDueDate(e.target.value)} /></div>
          <div className="space-y-2">
            <Label>{t("الضريبة")}</Label>
            <label className="flex h-9 cursor-pointer items-center gap-2 rounded-md border bg-background px-3 text-sm">
              <input type="checkbox" checked={applyVat} disabled={vatRate <= 0} onChange={(e) => setApplyVat(e.target.checked)} />
              {vatRate > 0 ? fill(t("إضافة ض.ق.م ({0}%)"), [qtyf(vatRate)]) : t("لا توجد نسبة ضريبة مضبوطة")}
            </label>
          </div>
          {!isEdit && (
            <div className="space-y-2">
              <Label>{t("القناة")}</Label>
              <select className={selectCls} value={channel} onChange={(e) => onChannel(e.target.value)}>
                {CHANNELS.map(([k, v]) => <option key={k} value={k}>{t(v)}</option>)}
              </select>
            </div>
          )}
          {!isEdit && channel !== "MANUAL" && (
            <>
              <div className="space-y-2">
                <Label>{t("رقم الطلب (")}{CHANNELS.find(([k]) => k === channel)?.[1]})</Label>
                <Input value={externalOrderId} onChange={(e) => setExternalOrderId(e.target.value)} placeholder={t("مثال: 407-...")} dir="ltr" />
              </div>
              <div className="space-y-2">
                <Label>{t("الشحن")}</Label>
                <Input type="number" step="0.01" min="0" value={shippingAmount} onChange={(e) => setShippingAmount(Number(e.target.value))} />
              </div>
            </>
          )}
          <div className="space-y-2 sm:col-span-2"><Label>{t("ملاحظات")}</Label><Input value={notes} onChange={(e) => setNotes(e.target.value)} placeholder={t("اختياري")} /></div>
        </div>
        <div className="grid grid-cols-1 items-end gap-x-4 gap-y-2 sm:grid-cols-2">
          <div className="space-y-2"><Label>{t("مسح باركود")}</Label><BarcodeScan onScan={addOrBumpItem} /></div>
          <div className="sm:pb-2.5"><LinePasteHint busy={clipboard.busy} /></div>
        </div>
        {/* Phones: one card per line — item, warehouse, then qty/price/discount side by side,
            so nothing hides behind a sideways scroll. Desktop keeps the sortable table. */}
        <ul className="space-y-3 sm:hidden">
          {lines.map((l, i) => {
            const opts = l.stock.filter((s) => s.qty > 0);
            const whOpts = opts.length ? opts : l.stock;
            const onHand = l.stock.find((s) => s.warehouseId === l.warehouseId)?.qty ?? 0;
            return (
              <li key={l.id} className="space-y-3 rounded-xl border p-3">
                <div className="flex items-start gap-2">
                  <span className="mt-2 w-5 shrink-0 text-xs tabular-nums text-muted-foreground">{i + 1}</span>
                  <div className="min-w-0 flex-1">
                    <ItemPicker selectionRevision={clipboard.revision} selectionKey={l.itemId}
                      selected={itemById.get(l.itemId) ? { name: itemById.get(l.itemId)!.nameAr ?? "", code: itemById.get(l.itemId)!.code, image: itemById.get(l.itemId)!.image } : null}
                      onSelect={(it) => pickItem(i, it)}
                    />
                  </div>
                  <Button variant="ghost" size="icon" onClick={() => removeLine(i)} aria-label={t("حذف")}><Trash2 className="size-4 text-destructive" /></Button>
                </div>
                <div className="space-y-1">
                  <Label className="text-xs text-muted-foreground">{t("المستودع")}</Label>
                  <WarehousePicker
                    options={whOpts}
                    value={l.warehouseId}
                    disabled={!l.itemId}
                    placeholder={l.itemId ? t("ابحث عن مستودع…") : t("اختر الصنف أولاً")}
                    onSelect={(id) => setLine(i, { warehouseId: id })}
                  />
                  {l.itemId && (
                    <p className={`text-xs tabular-nums ${onHand <= 0 ? "text-destructive" : "text-muted-foreground"}`}>{t("المخزون الحالي")}: {qtyf(onHand)}</p>
                  )}
                </div>
                <div className="grid grid-cols-3 gap-2">
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("الكمية")}</Label>
                    <Input type="number" inputMode="decimal" step="1" min="1" className="text-base" value={quantityDrafts[l.id] ?? l.quantity} onChange={(e) => {
                      const value = e.target.value;
                      setQuantityDrafts((drafts) => ({ ...drafts, [l.id]: value }));
                      if (value) setLine(i, { quantity: normalizeQuantity(value) });
                    }} onBlur={() => commitQuantity(i, l.id)} />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("السعر")}</Label>
                    <Input type="number" inputMode="decimal" step="0.01" className="text-base" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: Number(e.target.value), priceEdited: true })} />
                  </div>
                  <div className="space-y-1">
                    <Label className="text-xs text-muted-foreground">{t("خصم")}</Label>
                    <Input type="number" inputMode="decimal" step="0.01" className="text-base" value={l.discountAmount} onChange={(e) => setLine(i, { discountAmount: Number(e.target.value) })} />
                  </div>
                </div>
                {listPriced[l.itemId] && !l.priceEdited && (
                  <p className="text-[11px] text-muted-foreground">{t("من قائمة أسعار العميل")}</p>
                )}
                <div className="flex items-center justify-between border-t pt-2 text-sm">
                  <span className="text-muted-foreground">{t("الإجمالي")}</span>
                  <span className="font-semibold tabular-nums">{fmt(lineTotal(l, vatRate, applyVat))}</span>
                </div>
              </li>
            );
          })}
        </ul>
        <div className="hidden rounded-xl border sm:block">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-8" />
                <TableHead className="w-14 text-start">{t("صورة")}</TableHead>
                <TableHead className="w-72 min-w-64 text-start">{t("الصنف")}</TableHead>
                <TableHead className="w-48 text-start">{t("المستودع")}</TableHead>
                <TableHead className="w-24 text-start">{t("المخزون الحالي")}</TableHead>
                <TableHead className="w-24 text-center">{t("الكمية")}</TableHead>
                <TableHead className="w-32 text-center">{t("السعر")}</TableHead>
                <TableHead className="w-32 text-center">{t("خصم")}</TableHead>
                <TableHead className="w-28 text-start">{t("الإجمالي")}</TableHead>
                <TableHead className="w-10"></TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              <SortableLineRows
                items={lines}
                onReorder={setLines}
                clipboard={clipboard}
                renderCells={(l, i) => {
                  const opts = l.stock.filter((s) => s.qty > 0);
                  const whOpts = opts.length ? opts : l.stock;
                  const onHand = l.stock.find((s) => s.warehouseId === l.warehouseId)?.qty ?? 0;
                  return (
                    <>
                      <TableCell><ItemThumb src={itemById.get(l.itemId)?.image} /></TableCell>
                      <TableCell data-paste-column="itemId" className="min-w-64 max-w-72">
                        <ItemPicker selectionRevision={clipboard.revision} selectionKey={l.itemId}
                          selected={itemById.get(l.itemId) ? { name: itemById.get(l.itemId)!.nameAr ?? "", code: itemById.get(l.itemId)!.code, image: itemById.get(l.itemId)!.image } : null}
                          onSelect={(it) => pickItem(i, it)}
                        />
                      </TableCell>
                      <TableCell>
                        <WarehousePicker
                          options={whOpts}
                          value={l.warehouseId}
                          disabled={!l.itemId}
                          placeholder={l.itemId ? t("ابحث عن مستودع…") : t("اختر الصنف أولاً")}
                          onSelect={(id) => setLine(i, { warehouseId: id })}
                        />
                      </TableCell>
                      <TableCell className={`tabular-nums ${onHand <= 0 ? "text-destructive" : "text-muted-foreground"}`}>{l.itemId ? qtyf(onHand) : "—"}</TableCell>
                      <TableCell><Input data-paste-column="quantity" type="number" step="1" min="1" className="w-20 text-base" value={quantityDrafts[l.id] ?? l.quantity} onChange={(e) => {
                        const value = e.target.value;
                        setQuantityDrafts((drafts) => ({ ...drafts, [l.id]: value }));
                        if (value) setLine(i, { quantity: normalizeQuantity(value) });
                      }} onBlur={() => commitQuantity(i, l.id)} /></TableCell>
                      <TableCell>
                        <Input data-paste-column="unitPrice" type="number" step="0.01" className="w-28 text-base" value={l.unitPrice} onChange={(e) => setLine(i, { unitPrice: Number(e.target.value), priceEdited: true })} />
                        {/* Say where the number came from — a price that changes by itself is a support call. */}
                        {listPriced[l.itemId] && !l.priceEdited && (
                          <span className="mt-0.5 block text-[11px] text-muted-foreground">{t("من قائمة أسعار العميل")}</span>
                        )}
                      </TableCell>
                      <TableCell><Input data-paste-column="discountAmount" type="number" step="0.01" className="w-28 text-base" value={l.discountAmount} onChange={(e) => setLine(i, { discountAmount: Number(e.target.value) })} /></TableCell>
                      <TableCell className="font-medium">{fmt(lineTotal(l, vatRate, applyVat))}</TableCell>
                      <TableCell><Button variant="ghost" size="icon" onClick={() => removeLine(i)} aria-label={t("حذف")}><Trash2 className="size-4 text-destructive" /></Button></TableCell>
                    </>
                  );
                }}
              />
            </TableBody>
          </Table>
        </div>
        <Button variant="outline" onClick={addLine}><Plus className="size-4" />{t("إضافة بند")}</Button>

        <div className="flex items-start justify-between gap-4 text-sm">
          <div className="flex flex-col items-start gap-1">
            <div>{t("إجمالي الكمية:")} <span className="font-medium">{qtyf(totals.qty)}</span></div>
          </div>
          <div className="flex flex-col items-end gap-1">
            <div>{t("الإجمالي الفرعي:")} <span className="font-medium">{fmt(totals.subtotal)}</span></div>
            <div>{t("الخصم:")} <span className="font-medium">{fmt(totals.discount)}</span></div>
            <div>{t("الضريبة:")} <span className="font-medium">{fmt(totals.tax)}</span></div>
            {(Number(shippingAmount) || 0) > 0 && <div>{t("الشحن:")} <span className="font-medium">{fmt(Number(shippingAmount) || 0)}</span></div>}
            <div className="text-base font-bold text-primary">{t("الإجمالي:")} {fmt(totals.total)}</div>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
