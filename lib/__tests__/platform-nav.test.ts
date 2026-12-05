import { describe, expect, it } from "vitest";
import { platformNavItems } from "@/lib/platform-nav";

describe("Amazon platform navigation", () => {
  const platform = { id: "p", name: "Amazon", code: "AMAZON", integrationType: "amazon" };
  it("does not expose tools when the platform is inactive", () => {
    const rows = platformNavItems({ ...platform, isActive: false });
    expect(rows).toEqual([]);
  });
  it("retains all operational shortcuts for active Amazon channels, including custom codes", () => {
    const rows = platformNavItems({ ...platform, code: "AMAZON-EG", isActive: true });
    expect(rows).toHaveLength(8);
    expect(rows.some(r => r.href === "/platforms/amazon-eg/import")).toBe(true);
  });
  it("keeps non-Amazon provider navigation unchanged", () => {
    const noon = { ...platform, code: "NOON", integrationType: "noon" };
    expect(platformNavItems({ ...noon, isActive: false })).toEqual([]);
    expect(platformNavItems({ ...noon, isActive: true }).map(r => r.href)).toEqual(["/platforms/noon"]);
  });
});
