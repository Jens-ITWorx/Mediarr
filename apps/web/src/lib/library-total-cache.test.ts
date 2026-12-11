import { describe, expect, it } from "vitest";
import { headerTotal, readLastTotal, writeLastTotal } from "./library-total-cache.js";

describe("MA051 header total before the first page", () => {
  it("keeps the last whole-library total per library", () => {
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    expect(readLastTotal(storage, "mediarr.movies")).toBeNull();
    writeLastTotal(storage, "mediarr.movies", 1581);
    expect(readLastTotal(storage, "mediarr.movies")).toBe(1581);
    writeLastTotal(storage, "mediarr.movies", -1);
    expect(readLastTotal(storage, "mediarr.movies")).toBe(1581);
    store.set("mediarr.series.lastTotal", "abc");
    expect(readLastTotal(storage, "mediarr.series")).toBeNull();
  });

  it("prefers the live total and shows the last known one only while loading", () => {
    expect(headerTotal(12, 10, true)).toEqual({ kind: "live", total: 12 });
    expect(headerTotal(undefined, 10, true)).toEqual({ kind: "lastKnown", total: 10 });
    expect(headerTotal(undefined, 10, false)).toBeNull();
    expect(headerTotal(undefined, null, true)).toBeNull();
  });
});
