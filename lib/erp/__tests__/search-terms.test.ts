import { describe, expect, it } from "vitest";
import { foldText, searchWords } from "../search-terms";

describe("search words", () => {
  it("folds Arabic the way people type it", () => {
    expect(foldText("أحمد إسلام آمنة مكتبة مستشفى")).toBe("احمد اسلام امنه مكتبه مستشفي");
    expect(foldText("مُحَمَّد")).toBe("محمد");
  });
  it("splits into words, drops one-letter ones unless that is all, keeps codes with dashes whole", () => {
    expect(searchWords("  Ruby  Woo, matte ")).toEqual(["ruby", "woo", "matte"]);
    expect(searchWords("روج x أحمر")).toEqual(["روج", "احمر"]);
    expect(searchWords("PO-2026-0002")).toEqual(["po-2026-0002"]);
    expect(searchWords("«111-5094980-3518665»")).toEqual(["111-5094980-3518665"]);
    expect(searchWords("x")).toEqual(["x"]);
    expect(searchWords("a b c d e f g h i j k")).toHaveLength(8);
  });
});
