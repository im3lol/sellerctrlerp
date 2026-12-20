import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/saas/amazon-config", () => ({ getAmazonConfig: async () => null }));
import { checkClientCredentials } from "../lwa";

const answer = (status: number, body: unknown) =>
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status })));
afterEach(() => vi.unstubAllGlobals());

describe("checkClientCredentials", () => {
  it("invalid_client means the id/secret pair is wrong", async () => {
    answer(401, { error: "invalid_client" });
    expect(await checkClientCredentials("id", "bad")).toBe("invalid");
  });
  it("invalid_grant means the app was accepted and only the dummy token refused", async () => {
    answer(400, { error: "invalid_grant" });
    expect(await checkClientCredentials("id", "good")).toBe("valid");
  });
  it("never calls a pair valid when Amazon is down or answers something else", async () => {
    answer(503, {});
    expect(await checkClientCredentials("id", "x")).toBe("unknown");
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("fetch failed"); }));
    expect(await checkClientCredentials("id", "x")).toBe("unknown");
  });
});
