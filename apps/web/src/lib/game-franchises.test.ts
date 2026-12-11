import { describe, expect, it } from "vitest";
import { franchiseNotes } from "./game-franchises.js";

describe("OM101 franchise notes", () => {
  it("explains only the non-empty reasons a game is not grouped", () => {
    expect(franchiseNotes({ groups: [], unmatched: 2, unrecorded: 0, standalone: 1 })).toEqual([
      { key: "gameFranchises.unmatched", count: 2 },
      { key: "gameFranchises.standalone", count: 1 },
    ]);
    expect(franchiseNotes({ groups: [], unmatched: 0, unrecorded: 0, standalone: 0 })).toEqual([]);
  });
});
