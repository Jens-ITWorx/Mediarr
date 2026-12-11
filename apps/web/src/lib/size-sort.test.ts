import { describe, expect, it } from "vitest";
import { sortBySize } from "./size-sort.js";
import { parseListSearch } from "./library-list.js";

describe("size sorting", () => {
  const rows = [
    { id: "unknown", bytes: null },
    { id: "big", bytes: 1024 },
    { id: "b", bytes: 10 },
    { id: "a", bytes: 10 },
    { id: "empty", bytes: 0 },
  ];
  const sorted = (order: "asc" | "desc" | "default") =>
    sortBySize(
      rows,
      order,
      (r) => r.bytes,
      (r) => r.id
    );
  it("sorts numerically with stable identity ties and unknown last in both directions", () => {
    expect(sorted("asc").map((r) => r.id)).toEqual(["empty", "a", "b", "big", "unknown"]);
    expect(sorted("desc").map((r) => r.id)).toEqual(["big", "a", "b", "empty", "unknown"]);
    expect(rows[0]!.id).toBe("unknown");
    expect(sorted("default")).toEqual(rows);
  });
  it("treats nonfinite, negative and absent sizes as unknown, not zero", () => {
    const values = [NaN, undefined, -1, Infinity, 0];
    expect(
      sortBySize(
        values,
        "asc",
        (v) => v,
        (_, i) => String(i)
      )
    ).toEqual([0, NaN, undefined, -1, Infinity]);
  });
  it("retains size sort in library URLs", () => {
    expect(parseListSearch({ sort: "size", order: "desc" })).toEqual({
      sort: "size",
      order: "desc",
    });
  });
});
