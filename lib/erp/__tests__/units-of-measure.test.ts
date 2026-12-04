import { describe, expect, it } from "vitest";
import { normalizeUnitName, uniqueUnitCode, unitCodeSeed } from "@/lib/erp/units-of-measure";

describe("unit of measure validation helpers", () => {
  it("normalizes names without case or whitespace differences", () => {
    expect(normalizeUnitName("  Carton  Box ")).toBe("cartonbox");
    expect(normalizeUnitName("كرتونة\tصغيرة")).toBe("كرتونةصغيرة");
  });

  it("generates a compact Latin code seed and falls back for Arabic-only names", () => {
    expect(unitCodeSeed("Carton 12 pieces", "كرتونة")).toBe("CARTON12PI");
    expect(unitCodeSeed("", "كرتونة")).toBe("UOM");
  });

  it("suffixes generated codes uniquely while retaining the ten-character limit", () => {
    expect(uniqueUnitCode("CARTON", ["PCS", "CARTON", "CARTON-2"])).toBe("CARTON-3");
    expect(uniqueUnitCode("ABCDEFGHIJ", ["ABCDEFGHIJ", "ABCDEFGH-2"])).toBe("ABCDEFGH-3");
  });
});
