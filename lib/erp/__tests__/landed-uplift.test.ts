import { describe, it, expect } from "vitest";
import { upliftPerUnit } from "@/lib/erp/cost-adjust";

describe("upliftPerUnit", () => {
  it("spreads one posting over everything then on hand", () => {
    expect(upliftPerUnit([{ value: 250, onHand: 5 }])).toEqual({ quantity: 5, perUnit: 50 });
  });
  it("recaptures from sales cancelled one by one share the widest quantity, in any order", () => {
    const moves = [{ value: 100, onHand: 1 }, { value: 300, onHand: 4 }];
    expect(upliftPerUnit(moves)).toEqual({ quantity: 4, perUnit: 100 });
    expect(upliftPerUnit([...moves].reverse())).toEqual({ quantity: 4, perUnit: 100 });
  });
  it("is zero when the voucher never touched the bin", () => {
    expect(upliftPerUnit([])).toEqual({ quantity: 0, perUnit: 0 });
  });
});
