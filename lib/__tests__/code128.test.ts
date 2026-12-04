import { describe, it, expect } from "vitest";
import { code128Svg } from "../code128";

// viewBox width = total modules. For N data chars:
// 10 quiet + 11 start + 11*N data + 11 checksum + 13 stop + 10 quiet = 55 + 11*N
function viewBoxWidth(svg: string): number {
  const m = svg.match(/viewBox="0 0 (\d+) /);
  return m ? Number(m[1]) : -1;
}
function viewBoxHeight(svg: string): number {
  const m = svg.match(/viewBox="0 0 \d+ (\d+)"/);
  return m ? Number(m[1]) : -1;
}

describe("code128Svg", () => {
  it("returns an empty string when nothing is encodable", () => {
    expect(code128Svg("")).toBe("");
    expect(code128Svg("مرحبا")).toBe("");
  });

  it("sizes the viewBox from the module count", () => {
    expect(viewBoxWidth(code128Svg("ABC"))).toBe(88);
    expect(viewBoxWidth(code128Svg("A"))).toBe(66);
  });

  it("strips non-ASCII characters before encoding", () => {
    expect(code128Svg("AéB")).toBe(code128Svg("AB"));
  });

  it("renders the human-readable text only when showText is true", () => {
    expect(code128Svg("ABC")).toContain("<text");
    expect(code128Svg("ABC")).toContain(">ABC</text>");
    expect(code128Svg("ABC", 32, false)).not.toContain("<text");
  });

  it("uses barHeight for the bars and adds 10 units for the text row", () => {
    expect(code128Svg("A", 40, true)).toContain('height="40"');
    expect(viewBoxHeight(code128Svg("A", 40, true))).toBe(50);
    expect(viewBoxHeight(code128Svg("A", 40, false))).toBe(40);
  });

  it("starts with a white background and draws only black rects inside <g>", () => {
    expect(code128Svg("A")).toContain("<svg");
    expect(code128Svg("A")).toContain('<rect width="66" height="42" fill="white"/>');
    expect(code128Svg("A")).toContain('<g fill="black">');
  });
});
