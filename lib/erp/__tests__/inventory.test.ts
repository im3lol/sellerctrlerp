import { describe, expect, it } from "vitest";
import { finalizeStockValueMovement } from "../inventory";

describe("stock movement values", () => {
  it("values an IN of 3 @ 3.3333 in whole piasters", () => {
    const result = finalizeStockValueMovement(0, 0, 3, 3 * 3.3333);

    expect(result.totalCost).toBe(10);
    expect(result.balanceValue).toBe(10);
  });

  it("values an OUT of one unit at 3.33", () => {
    const result = finalizeStockValueMovement(3, 10, -1, -(1 * 3.3333));

    expect(result.totalCost).toBe(3.33);
    expect(result.balanceValue).toBe(6.67);
  });

  it("flushes the remaining value when the final OUT reaches zero quantity", () => {
    const result = finalizeStockValueMovement(2, 6.67, -2, -6.66);

    expect(result.balanceQuantity).toBe(0);
    expect(result.totalCost).toBe(6.67);
    expect(result.balanceValue).toBe(0);
  });

  it("rounds a REVALUE delta of 0.005 to one piaster", () => {
    const result = finalizeStockValueMovement(3, 10, 0, 0.005);

    expect(result.totalCost).toBe(0.01);
    expect(result.balanceValue).toBe(10.01);
  });
});
