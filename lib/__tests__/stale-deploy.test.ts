import { describe, expect, it } from "vitest";
import { isStaleDeployError } from "@/lib/stale-deploy";

describe("isStaleDeployError", () => {
  it("recognises errors a reload fixes", () => {
    expect(isStaleDeployError(new Error('Server Action "abc" was not found on the server.'))).toBe(true);
    expect(isStaleDeployError(Object.assign(new Error("Loading chunk 123 failed."), { name: "ChunkLoadError" }))).toBe(true);
    expect(isStaleDeployError(new Error("An unexpected response was received from the server."))).toBe(true);
    expect(isStaleDeployError(new TypeError("Failed to fetch dynamically imported module: /x.js"))).toBe(true);
  });
  it("leaves real page errors alone", () => {
    expect(isStaleDeployError(new Error("الأمر غير موجود"))).toBe(false);
    expect(isStaleDeployError(new TypeError("Cannot read properties of undefined"))).toBe(false);
    expect(isStaleDeployError(null)).toBe(false);
  });
});
