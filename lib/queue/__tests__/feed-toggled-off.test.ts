import { beforeEach, describe, expect, it, vi } from "vitest";

// A feed switched off on the platform must still advance its cadence timer; otherwise the
// scheduler sees it overdue and re-runs it every tick (REMOVALS ran every minute).
const { markSync, finishRun, fetchRemovals } = vi.hoisted(() => ({
  markSync: vi.fn(async () => {}), finishRun: vi.fn(async () => {}), fetchRemovals: vi.fn(),
}));
vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/erp/sync-runs", () => ({ startRun: async () => "run-1", finishRun }));
vi.mock("@/lib/erp/marketplace/sync-core", () => ({
  prepareSync: async () => ({ flags: { returns: false, removals: false } }),
  markSync,
  syncRemovalsCore: fetchRemovals,
  syncReturnsCore: fetchRemovals,
}));
vi.mock("@/lib/db-scope", () => ({ withOrgScope: vi.fn() }));
vi.mock("@/lib/log", () => ({ log: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("../queues", () => ({ enqueue: vi.fn(), QUEUES: {} }));
vi.mock("@/lib/erp/marketplace/ingest", () => ({}));
vi.mock("@/lib/erp/marketplace/inventory-audit-core", () => ({}));
vi.mock("@/lib/erp/erp-context", () => ({ runWithErpContext: vi.fn() }));
vi.mock("@/lib/erp/marketplace/amazon/client", () => ({ withRequestCount: vi.fn() }));
vi.mock("@/lib/erp/permissions", () => ({ allErpPermissions: () => [] }));
import { runRemovalsJob, runReturnsJob } from "../handlers";

beforeEach(() => vi.clearAllMocks());

describe.each([
  ["removals", runRemovalsJob, "removalsSyncedAt"],
  ["returns", runReturnsJob, "returnsSyncedAt"],
] as const)("%s switched off", (_name, run, field) => {
  it("advances its timer without calling Amazon", async () => {
    await run({ orgId: "org", provider: "amazon" });
    expect(markSync).toHaveBeenCalledWith("org", "amazon", { [field]: expect.any(Date) });
    expect(finishRun).toHaveBeenCalledWith("org", "run-1", "OK", {});
    expect(fetchRemovals).not.toHaveBeenCalled();
  });
});
