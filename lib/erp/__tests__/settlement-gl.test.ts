import { describe, it, expect } from "vitest";
import { nonOrderGL, orderFees, perOrderFeesByCat, nonOrderFeesByCat, perOrderGL, splitSettlementRows, type SettleAmounts } from "@/lib/erp/settlement-gl";

const amt = (o: Partial<SettleAmounts> & { type: string }): SettleAmounts => ({
  productSales: 0, shippingCredits: 0, promotionalRebates: 0, sellingFees: 0, fbaFees: 0, otherTransactionFees: 0, other: 0, total: 0, ...o,
});

describe("perOrderFeesByCat", () => {
  it("maps the order fee buckets to referral/fba/other_txn (positive) and sums to orderFees", () => {
    const rows = [amt({ type: "Order", sellingFees: -15, fbaFees: -10, otherTransactionFees: -2, productSales: 100, total: 73 })];
    const by = perOrderFeesByCat(rows);
    expect(by).toEqual({ referral: 15, fba: 10, other_txn: 2 });
    // Split must equal the single fee amount it replaces → residual line is 0, entry balances.
    expect(by.referral! + by.fba! + by.other_txn!).toBeCloseTo(rows.reduce((s, r) => s + orderFees(r), 0), 2);
  });
});

describe("nonOrderFeesByCat", () => {
  it("classifies ads/storage/reimbursement and sums (all categories) to nonOrderGL.fees", () => {
    const raw = [
      { type: "ServiceFee", description: "Sponsored Products", total: -30 }, // advertising expense
      { type: "FBA Inventory Fee", description: "Storage fee", total: -12 },  // storage expense
      { type: "Adjustment", description: "SAFE-T reimbursement", total: 20 }, // reimbursement income
      { type: "Transfer", description: "payout", total: -500 },               // excluded (bank)
    ];
    const by = nonOrderFeesByCat(raw);
    expect(by.advertising).toBe(30);
    expect(by.storage).toBe(12);
    expect(by.reimbursement).toBe(-20);
    // Sum over EVERY category (incl. the negative reimbursement) equals the aggregate fee
    // amount being split → the settlement entry's residual line makes it balance exactly.
    const catSum = Object.values(by).reduce((s: number, v) => s + (v ?? 0), 0);
    const gl = nonOrderGL(raw.map((r) => amt({ type: r.type, total: r.total })));
    expect(catSum).toBeCloseTo(gl.fees, 2);
  });
});

describe("refund rows", () => {
  const rows = [
    { id: "o", type: "Order", salesOrderId: "so1" },
    { id: "r", type: "Refund", salesOrderId: "so1" },
    { id: "x", type: "Refund", salesOrderId: null },
    { id: "f", type: "ServiceFee", salesOrderId: null },
  ];

  it("post with their order when postRefunds is on; held without an order", () => {
    const s = splitSettlementRows(rows, { postRefunds: true });
    expect(s.orderGroups.get("so1")!.map((r) => r.id)).toEqual(["o", "r"]);
    expect(s.heldOrderRows.map((r) => r.id)).toEqual(["x"]);
    expect(s.refundRows).toEqual([]);
    expect(s.nonOrderRows.map((r) => r.id)).toEqual(["f"]);
  });

  it("stay out of the GL when the return workflow owns them", () => {
    const s = splitSettlementRows(rows);
    expect(s.refundRows.map((r) => r.id)).toEqual(["r", "x"]);
    expect(s.orderGroups.get("so1")!.map((r) => r.id)).toEqual(["o"]);
  });

  it("a refund debits the receivable and credits the wallet and the refunded fees", () => {
    // Customer refunded 114; Amazon gives back 4 of its referral fee, so 110 leaves the wallet.
    const gl = perOrderGL([amt({ type: "Refund", productSales: -114, sellingFees: 4, total: -110 })]);
    expect(gl).toEqual({ clearing: -110, fees: -4, receivable: -114 }); // −receivable → Dr AR 114
  });

  it("sale and full refund in one run net the wallet to the fees Amazon kept", () => {
    const gl = perOrderGL([
      amt({ type: "Order", productSales: 114, sellingFees: -17, total: 97 }),
      amt({ type: "Refund", productSales: -114, sellingFees: 4, total: -110 }),
    ]);
    expect(gl.receivable).toBe(0);
    expect(gl.clearing).toBe(-13);
    expect(gl.fees).toBe(13);
  });
});
