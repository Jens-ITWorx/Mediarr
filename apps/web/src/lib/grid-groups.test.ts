import { describe, expect, it } from "vitest";
import { gridGroup, groupStarts } from "./grid-groups.js";

describe("grid groups", () => {
  const now = Date.parse("2026-11-06T12:00:00Z");

  it("groups a year sort in decades", () => {
    expect(gridGroup("year", { year: 1994 }, "en", now)).toEqual({ key: "d1990", label: "1990s" });
    expect(gridGroup("year", { year: null }, "en", now)?.key).toBe("none");
  });

  it("groups a date-added sort in this week and months", () => {
    expect(gridGroup("added", { addedAt: "2026-11-04T10:00:00Z" }, "en", now)).toEqual({ key: "week", label: "This week" });
    expect(gridGroup("added", { addedAt: "2026-10-12T10:00:00Z" }, "en", now)).toEqual({ key: "m2026-9", label: "October 2026" });
    expect(gridGroup("added", { addedAt: "2026-10-12T10:00:00Z" }, "nl-BE", now)?.label).toBe("Oktober 2026");
  });

  it("draws no headings for other sorts", () => {
    expect(gridGroup("title", { year: 2000 }, "en", now)).toBeNull();
    expect(groupStarts([{ id: "a" }], () => null).size).toBe(0);
  });

  it("marks where each group starts", () => {
    const rows = [
      { id: "a", year: 1991 },
      { id: "b", year: 1995 },
      { id: "c", year: 2003 },
    ];
    expect([...groupStarts(rows, (row) => gridGroup("year", row, "en", now))]).toEqual([
      ["a", "1990s"],
      ["c", "2000s"],
    ]);
  });
});
