import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/erp/auth-guard", () => ({ getMemberAccess: vi.fn() }));
vi.mock("@/lib/erp/entitlements", () => ({ getEnabledModules: vi.fn() }));

const { allowedDocumentSources, notesSnippet, isolateNumbers, DOCUMENT_SOURCES } = await import("@/lib/erp/document-search");

describe("allowedDocumentSources", () => {
  it("only offers documents whose list page the member may open", () => {
    const labels = allowedDocumentSources(new Set(["sales.view"])).map((s) => s.label);
    expect(labels).toContain("فاتورة بيع");
    expect(labels).not.toContain("فاتورة شراء");
    expect(labels).not.toContain("قيد يومية");
  });

  it("offers nothing without view permissions", () => {
    expect(allowedDocumentSources(new Set())).toEqual([]);
  });

  it("links every source to a detail route under its base", () => {
    for (const s of DOCUMENT_SOURCES) expect(s.base).toMatch(/^\/(sales|purchases|accounting|inventory)\//);
  });
});

describe("notesSnippet", () => {
  it("returns short notes whole, with whitespace flattened", () => {
    expect(notesSnippet("طلب أمازون\n111-5094980-3518665", "111")).toBe("طلب أمازون 111-5094980-3518665");
  });

  it("keeps the match in view inside long notes", () => {
    const notes = "ملاحظة طويلة ".repeat(20) + "111-5094980-3518665" + " نهاية".repeat(20);
    const out = notesSnippet(notes, "5094980", 60)!;
    expect(out).toContain("5094980");
    expect(out.startsWith("…")).toBe(true);
  });

  it("returns null for empty notes", () => {
    expect(notesSnippet(null, "x")).toBeNull();
  });
});

describe("isolateNumbers", () => {
  it("wraps an order id in an LTR isolate so it is not reversed in Arabic text", () => {
    expect(isolateNumbers("طلب أمازون 111-5094980-3518665")).toBe("طلب أمازون ⁦111-5094980-3518665⁩");
  });
});

describe("isolateNumbers with document codes", () => {
  it("keeps a letter prefix with its number", () => {
    expect(isolateNumbers("فاتورة تسليم DLV-2026-0003")).toBe("فاتورة تسليم ⁦DLV-2026-0003⁩");
  });
  it("leaves plain words alone", () => {
    expect(isolateNumbers("Amazon order")).toBe("Amazon order");
  });
});
