import { describe, expect, it, vi } from "vitest";

const { state } = vi.hoisted(() => ({ state: { live: true, modules: ["marketplace"] as string[] } }));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/erp/subscription", () => ({ getSubscriptionState: async () => state }));

import { orgIsLive, orgMaySync } from "../org-gate";

describe("background work follows the subscription", () => {
  it("syncs a live company with the marketplace module", async () => {
    Object.assign(state, { live: true, modules: ["sales", "marketplace"] });
    expect(await orgMaySync("o")).toBe(true);
    expect(await orgIsLive("o")).toBe(true);
  });
  it("stops a suspended or expired company", async () => {
    Object.assign(state, { live: false, modules: [] });
    expect(await orgMaySync("o")).toBe(false);
    expect(await orgIsLive("o")).toBe(false);
  });
  it("stops marketplace syncs on a plan without the module", async () => {
    Object.assign(state, { live: true, modules: ["sales", "inventory"] });
    expect(await orgMaySync("o")).toBe(false);
    expect(await orgIsLive("o")).toBe(true);
  });
});
