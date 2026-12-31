import { describe, it, expect } from "vitest";
import {
  cairoOffsetMinutes,
  cairoDay,
  cairoDayStart,
  cairoMonthRange,
  cairoRange,
} from "../cairo-day";

describe("Cairo time utilities", () => {
  it("cairoOffsetMinutes normal time", () => {
    expect(cairoOffsetMinutes(new Date("2026-01-15T12:00:00Z"))).toBe(120);
  });

  it("cairoDay transitions", () => {
    expect(cairoDay(new Date("2026-10-31T23:30:00Z"))).toBe("2026-11-01");
    expect(cairoDay(new Date("2026-11-01T21:59:00Z"))).toBe("2026-11-01");
    expect(cairoDay(new Date("2026-11-01T22:00:00Z"))).toBe("2026-11-02");
  });

  it("cairoDayStart", () => {
    expect(cairoDayStart("2026-11-01").toISOString()).toBe(
      "2026-10-31T22:00:00.000Z"
    );
  });

  it("cairoMonthRange", () => {
    const range = cairoMonthRange("2026-11");
    expect(range.from.toISOString()).toBe(
      "2026-10-31T22:00:00.000Z"
    );
    expect(range.to.toISOString()).toBe(
      "2026-11-30T21:59:59.999Z"
    );
  });

  it("summer DST", () => {
    expect(cairoOffsetMinutes(new Date("2026-07-15T12:00:00Z"))).toBe(180);
    expect(cairoDayStart("2026-07-15").toISOString()).toBe(
      "2026-07-14T21:00:00.000Z"
    );
  });

  it("invalid inputs", () => {
    expect(() => cairoDayStart("2026-13-01")).toThrow(
      "تاريخ غير صالح"
    );
    expect(() => cairoMonthRange("2026-13")).toThrow(
      "شهر غير صالح"
    );
  });

  it("from after to", () => {
    expect(() =>
      cairoRange("2026-11-02", "2026-11-01")
    ).toThrow("بداية الفترة بعد نهايتها");
  });
});
