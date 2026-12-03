import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

// A "use server" file may only export async functions (types are erased). One stray
// `export const` breaks every server action its page bundles: the Amazon import
// preview crashed on any file because of one.
function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" ? [] : files(p);
    return /\.tsx?$/.test(n) ? [p] : [];
  });
}

describe("use server files", () => {
  it("export only async functions", () => {
    const bad: string[] = [];
    for (const f of files(join(process.cwd(), "app"))) {
      const src = readFileSync(f, "utf8");
      if (!src.trimStart().startsWith('"use server"')) continue;
      for (const line of src.split("\n")) {
        if (!line.startsWith("export ")) continue;
        if (/^export (async function|type |interface |default async function)/.test(line)) continue;
        bad.push(`${f}: ${line.trim()}`);
      }
    }
    expect(bad).toEqual([]);
  });
});
