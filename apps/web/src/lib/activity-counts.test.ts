import { describe, expect, it } from "vitest";
import { countLabel, countsQuery, pageRangeText } from "./activity-counts.js";

describe("activity counts (OP012 / OP014)", () => {
  it("labels exact and bounded counts", () => {
    expect(countLabel({ count: 7, more: false })).toBe("7");
    expect(countLabel({ count: 500, more: true })).toBe("500+");
    expect(countLabel(undefined)).toBeNull();
  });
  it("keeps filters but drops paging from the counts query", () => {
    expect(countsQuery("limit=50&order=desc&text=dune&cursor=abc")).toBe("text=dune");
  });
  it("describes the visible range against the total", () => {
    expect(pageRangeText(1, 50, 50, { count: 312, more: false })).toMatch(/1.+50.+312/);
    expect(pageRangeText(2, 50, 50, { count: 500, more: true })).toMatch(/51.+100.+500/);
    expect(pageRangeText(1, 50, 0, { count: 0, more: false })).toBeNull();
    expect(pageRangeText(1, 50, 10, undefined)).toBeNull();
  });
});
