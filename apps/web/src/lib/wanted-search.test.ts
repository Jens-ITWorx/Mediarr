import { describe, expect, it } from "vitest";
import { parseWantedSearch } from "./wanted-search.js";

describe("Wanted URL search", () => {
  it("FS117: keeps the longest-missing order and its date-prefixed cursor", () => {
    expect(parseWantedSearch({ sortBy: "missingSince", cursor: "2021-03-04|movie:abc-123" })).toEqual({
      sortBy: "missingSince",
      cursor: "2021-03-04|movie:abc-123",
    });
  });

  it("keeps plain category cursors and drops forged or unknown values", () => {
    expect(parseWantedSearch({ cursor: "movie:abc" })).toEqual({ cursor: "movie:abc" });
    expect(parseWantedSearch({ cursor: "2021-3-4|movie:abc" })).toEqual({});
    expect(parseWantedSearch({ cursor: "x|movie:abc" })).toEqual({});
    expect(parseWantedSearch({ sortBy: "title" })).toEqual({});
  });

  it("does not offer longest-missing for the cutoff list", () => {
    expect(parseWantedSearch({ state: "cutoff", sortBy: "missingSince" })).toEqual({ state: "cutoff" });
  });
});
