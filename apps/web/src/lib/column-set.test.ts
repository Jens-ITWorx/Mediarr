import { afterEach, describe, expect, it, vi } from "vitest";
import { readColumnSet } from "./column-set.js";

const columns = [
  { id: "title", label: "Title", required: true },
  { id: "year", label: "Year" },
  { id: "size", label: "Size" },
];

describe("column sets", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows every column by default and keeps required columns visible", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", { getItem: (key: string) => store.get(key) ?? null });
    expect([...readColumnSet("k", columns)].sort()).toEqual(["size", "title", "year"]);
    // Only hidden columns are stored: unknown ids are ignored, required ones can never hide,
    // and a column added later is visible.
    store.set("k", JSON.stringify({ hidden: ["year", "unknown", "title"] }));
    expect([...readColumnSet("k", columns)].sort()).toEqual(["size", "title"]);
  });

  it("falls back to every column when storage is blocked or malformed", () => {
    vi.stubGlobal("localStorage", { getItem: () => "{not json" });
    expect(readColumnSet("k", columns).size).toBe(3);
    vi.stubGlobal("localStorage", {
      getItem: () => {
        throw new Error("blocked");
      },
    });
    expect(readColumnSet("k", columns).size).toBe(3);
  });
});
