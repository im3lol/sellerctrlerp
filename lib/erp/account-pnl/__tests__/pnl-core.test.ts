import { describe, it, expect } from "vitest";
import { computePnl, splitEvenly, type PnlInput } from "../pnl-core";
describe("splitEvenly", () => {
  it("splits positive amounts correctly", () => {
    expect(splitEvenly(100.01, 2)).toEqual([50.01, 50]);
    expect(splitEvenly(10, 3)).toEqual([3.34, 3.33, 3.33]);
  });
  it("splits negative amounts correctly", () => {
    expect(splitEvenly(-0.03, 2)).toEqual([-0.02, -0.01]);
  });
  it("throws when parts <= 0", () => {
    expect(() => splitEvenly(10, 0)).toThrow("لازم حساب واحد على الأقل");
  });
});
describe("computePnl", () => {
  const accounts = ["AMAZON_AXEL", "AMAZON_NOVENA"];
  it("basic two accounts scenario", () => {
    const input: PnlInput = {
      accounts,
      orders: [
        { account: "AMAZON_AXEL", itemPrice: 200, quantity: 2, cost: 120, costKnown: true },
        { account: "AMAZON_NOVENA", itemPrice: 100, quantity: 1, cost: 50, costKnown: true }
      ],
      refunds: [{ account: "AMAZON_AXEL", amount: 30 }],
      reimbursements: [],
      fees: [
        { account: "AMAZON_AXEL", kind: "amazon", amount: 40 },
        { account: "AMAZON_NOVENA", kind: "ads", amount: 10 }
      ],
      manualExpenses: [{ account: null, amount: 100 }]
    };
    const result = computePnl(input);
    // Axel
    expect(result["grossSales"].byAccount["AMAZON_AXEL"]).toBe(200);
    expect(result["refunds"].byAccount["AMAZON_AXEL"]).toBe(30);
    expect(result["netSales"].byAccount["AMAZON_AXEL"]).toBe(170);
    expect(result["netCost"].byAccount["AMAZON_AXEL"]).toBe(120);
    expect(result["grossProfit"].byAccount["AMAZON_AXEL"]).toBe(50);
    expect(result["totalExpenses"].byAccount["AMAZON_AXEL"]).toBe(90);
    expect(result["netProfit"].byAccount["AMAZON_AXEL"]).toBe(-40);
    // Novena
    expect(result["grossSales"].byAccount["AMAZON_NOVENA"]).toBe(100);
    expect(result["netSales"].byAccount["AMAZON_NOVENA"]).toBe(100);
    expect(result["netCost"].byAccount["AMAZON_NOVENA"]).toBe(50);
    expect(result["grossProfit"].byAccount["AMAZON_NOVENA"]).toBe(50);
    expect(result["totalExpenses"].byAccount["AMAZON_NOVENA"]).toBe(60);
    expect(result["netProfit"].byAccount["AMAZON_NOVENA"]).toBe(-10);
    // Total
    expect(result["netProfit"].total).toBe(-50);
    expect(result["unitsSold"].total).toBe(3);
  });
  it("ordersMissingCost counts when costKnown is false", () => {
    const input: PnlInput = {
      accounts,
      orders: [
        { account: "AMAZON_AXEL", itemPrice: 100, quantity: 1, cost: 0, costKnown: false }
      ],
      refunds: [],
      reimbursements: [],
      fees: [],
      manualExpenses: []
    };
    const result = computePnl(input);
    expect(result["ordersMissingCost"].byAccount["AMAZON_AXEL"]).toBe(1);
  });
  it("unclassified rows are added to total and unclassified only", () => {
    const input: PnlInput = {
      accounts,
      orders: [
        { account: "UNKNOWN", itemPrice: 50, quantity: 1, cost: 0, costKnown: true }
      ],
      refunds: [],
      reimbursements: [],
      fees: [],
      manualExpenses: []
    };
    const result = computePnl(input);
    expect(result["grossSales"].total).toBe(50);
    expect(result["grossSales"].unclassified).toBe(50);
    expect(result["grossSales"].byAccount["AMAZON_AXEL"]).toBe(0);
    expect(result["grossSales"].byAccount["AMAZON_NOVENA"]).toBe(0);
  });
  it("reimbursement adds to sales and cost correctly", () => {
    const input: PnlInput = {
      accounts,
      orders: [],
      refunds: [],
      reimbursements: [
        { account: "AMAZON_NOVENA", amount: 80, productCost: 30 }
      ],
      fees: [],
      manualExpenses: []
    };
    const result = computePnl(input);
    expect(result["reimbursementSales"].byAccount["AMAZON_NOVENA"]).toBe(80);
    expect(result["reimbursementCost"].byAccount["AMAZON_NOVENA"]).toBe(30);
    expect(result["grossProfit"].byAccount["AMAZON_NOVENA"]).toBe(50);
  });
});
