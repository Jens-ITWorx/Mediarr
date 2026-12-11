import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { discover, type RegisteredRoot } from "./index.js";

/**
 * Bulk-scale behaviour (§32). A realistic library root can hold tens of thousands of files; the
 * contract is that ONE request never returns (or walks) an unbounded amount, and that paging through
 * the whole set is exhaustive and non-repeating.
 */

let tmp: string;
let roots: RegisteredRoot[];
const src = () => path.join(tmp, "src");

beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-scale-"));
  mkdirSync(src(), { recursive: true });
  roots = [{ id: "downloads", kind: "downloads", path: src(), writable: false }];
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

/** 10k candidates spread over nested directories, as a real library would be. */
function seed(count: number): void {
  for (let i = 0; i < count; i++) {
    const dir = path.join(src(), `d${Math.floor(i / 250)}`);
    if (i % 250 === 0) mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, `File.${String(i).padStart(5, "0")}.mkv`), "x");
  }
}

describe("discovery scales to a large root", () => {
  it("S2: skips the per-root recycle bin", async () => {
    mkdirSync(path.join(src(), ".mediarr-recycle", "2026-10-29"), { recursive: true });
    writeFileSync(path.join(src(), ".mediarr-recycle", "2026-10-29", "id-Old.mkv"), "x");
    writeFileSync(path.join(src(), "Kept.mkv"), "x");
    const page = await discover(src(), null, { roots });
    expect(page.files.map((f) => path.basename(f.path))).toEqual(["Kept.mkv"]);
  });
  it("bounds ONE response regardless of how many candidates exist", async () => {
    seed(2_000);
    const page = await discover(src(), null, { roots, limit: 500 });
    // the server never hands back the whole library in one response
    expect(page.files.length).toBe(500);
    expect(page.cursor).not.toBeNull();
  });

  it("pages through 10k candidates exhaustively, with no repeats and no losses", async () => {
    seed(10_000);
    const seen = new Set<string>();
    let cursor: string | null = null;
    let requests = 0;
    for (;;) {
      const page: Awaited<ReturnType<typeof discover>> = await discover(src(), cursor, {
        roots,
        limit: 1000,
      });
      requests++;
      for (const f of page.files) {
        // a repeat would mean the cursor is not a stable position in the walk
        expect(seen.has(f.relativePath)).toBe(false);
        seen.add(f.relativePath);
      }
      cursor = page.cursor;
      if (!cursor || requests > 40) break;
    }
    expect(seen.size).toBe(10_000);
    // bounded page size means a bounded number of round trips, not one giant response
    expect(requests).toBeLessThanOrEqual(20);
  }, 180_000);

  it("caps the entries visited in a single call so a pathological root cannot pin the server", async () => {
    seed(3_000);
    const page = await discover(src(), null, { roots, limit: 1000, maxEntries: 200 });
    expect(page.truncated).toBe(true);
    expect(page.scannedEntries).toBeLessThanOrEqual(200);
    expect(page.files.length).toBeLessThan(1000);
  });

  it("clamps an absurd page size rather than trusting the caller", async () => {
    seed(2_000);
    const page = await discover(src(), null, { roots, limit: 99_999 });
    // the limit is clamped to the documented ceiling
    expect(page.files.length).toBeLessThanOrEqual(1000);
  });
});
