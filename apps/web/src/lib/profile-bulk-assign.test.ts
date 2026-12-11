import { describe, expect, it } from "vitest";
import { bulkAssignQueryString, bulkAssignYearProblem, parseBulkAssignCandidates, titlesToMove } from "./profile-bulk-assign.js";

describe("ST017 bulk assign from the profile editor", () => {
  it("builds the filter query and checks the year range", () => {
    expect(bulkAssignQueryString({ domain: "movie", currentSetup: "any", tagId: "", yearFrom: "", yearTo: "" })).toBe("domain=movie&currentSetup=any");
    expect(bulkAssignQueryString({ domain: "series", currentSetup: "none", tagId: "7", yearFrom: "1990", yearTo: " 2000 " })).toBe(
      "domain=series&currentSetup=none&tagId=7&yearFrom=1990&yearTo=2000"
    );
    expect(bulkAssignYearProblem({ yearFrom: "2001", yearTo: "2000" })).toBe(true);
    expect(bulkAssignYearProblem({ yearFrom: "20x1", yearTo: "" })).toBe(true);
    expect(bulkAssignYearProblem({ yearFrom: "", yearTo: "2000" })).toBe(false);
  });

  it("reads candidates and counts only titles that would move", () => {
    const parsed = parseBulkAssignCandidates({
      setups: [{ id: "hd", name: "HD", updatedAt: "2026-11-01T00:00:00.000Z" }],
      allSetups: [{ id: "hd", name: "HD" }],
      titles: [
        { id: "a", title: "A", year: 2000, currentSetupId: "hd" },
        { id: "b", title: "B", year: null, currentSetupId: null },
      ],
      total: 2,
      truncated: false,
    })!;
    expect(titlesToMove(parsed, "hd")).toEqual(["b"]);
    expect(parseBulkAssignCandidates({ setups: [], allSetups: [], titles: [{ id: 1 }], total: 1, truncated: false })).toBeNull();
  });
});
