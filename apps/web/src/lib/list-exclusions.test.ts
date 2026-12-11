import { describe, expect, it } from "vitest";
import { filterExclusions } from "./list-exclusions.js";

const rows = [
  { id: "a", title: "Dune", reason: "removed by you", createdAt: "2026-10-01T00:00:00Z" },
  { id: "b", title: "Alien", reason: "already watched", createdAt: "2026-11-01T00:00:00Z" },
];

describe("import-list exclusions (ST064)", () => {
  it("lists the newest first and searches title and reason", () => {
    expect(filterExclusions(rows, "").map((row) => row.id)).toEqual(["b", "a"]);
    expect(filterExclusions(rows, "dune").map((row) => row.id)).toEqual(["a"]);
    expect(filterExclusions(rows, "WATCHED").map((row) => row.id)).toEqual(["b"]);
    expect(filterExclusions(rows, "zzz")).toEqual([]);
  });
});
