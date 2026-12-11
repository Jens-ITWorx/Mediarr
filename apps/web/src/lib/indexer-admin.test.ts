import { describe, expect, it } from "vitest";
import { isPrivateTracker, movePriority, priorityOrder, seedRule } from "./indexer-admin.js";

const rows = [
  { id: "a", name: "Alpha", priority: 10 },
  { id: "b", name: "Beta", priority: 20 },
  { id: "c", name: "Gamma", priority: 20 },
];

describe("indexer priority order (ST050)", () => {
  it("orders by priority then name", () => {
    expect(priorityOrder(rows).map((row) => row.id)).toEqual(["a", "b", "c"]);
  });
  it("swaps distinct neighbours and spreads ties", () => {
    expect(movePriority(rows, "b", "up")).toEqual([{ id: "b", priority: 10 }, { id: "a", priority: 20 }]);
    expect(movePriority(rows, "c", "up")).toEqual([{ id: "a", priority: 1 }, { id: "c", priority: 2 }, { id: "b", priority: 3 }]);
    expect(movePriority(rows, "a", "up")).toEqual([]);
    expect(movePriority(rows, "c", "down")).toEqual([]);
    expect(movePriority(rows, "missing", "down")).toEqual([]);
  });
});

describe("seed rule and private trackers (ST052)", () => {
  it("shows only the configured parts", () => {
    expect(seedRule({ seedRatio: 1, seedTimeMinutes: 4320 })).toEqual({ ratio: 1, hours: 72 });
    expect(seedRule({ seedRatio: null, seedTimeMinutes: 90 })).toEqual({ ratio: null, hours: 1.5 });
    expect(seedRule({ seedRatio: 0, seedTimeMinutes: null })).toBeNull();
  });
  it("knows private only from a declared definition type", () => {
    expect(isPrivateTracker("private")).toBe(true);
    expect(isPrivateTracker("semi-private")).toBe(true);
    expect(isPrivateTracker("public")).toBe(false);
    expect(isPrivateTracker(null)).toBe(false);
  });
});
