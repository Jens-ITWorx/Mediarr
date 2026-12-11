import { describe, expect, it } from "vitest";
import { BLOCK_REASONS, recoveryActionRoute, selectAllPackCandidates } from "./recovery-actions.js";

describe("Download Problems actions", () => {
  const problem = { resourceRef: "movie:abc", releaseTitle: "Dune 2021 1080p" };
  it("turns the two former dead buttons into navigation (OP067)", () => {
    expect(recoveryActionRoute("review-quarantine", problem)).toEqual({ kind: "quarantine" });
    expect(recoveryActionRoute("interactive-search", problem)).toEqual({
      kind: "search",
      href: "/explorer?resourceRef=movie%3Aabc&title=Dune+2021+1080p",
    });
    expect(recoveryActionRoute("interactive-search", { ...problem, resourceRef: null })).toEqual({ kind: "unavailable" });
  });
  it("selects every ready pack candidate with the anchor first, within the limit (OP109)", () => {
    expect(selectAllPackCandidates(["a", "b", "anchor", "c"], "anchor")).toEqual(["anchor", "a", "b", "c"]);
    expect(selectAllPackCandidates(["a", "b", "c"], "anchor", 2)).toEqual(["anchor", "a"]);
  });
  it("asks before blocking and runs the rest as commands (OP069)", () => {
    expect(recoveryActionRoute("block-release", problem)).toEqual({ kind: "confirm-block" });
    expect(recoveryActionRoute("re-hunt", problem)).toEqual({ kind: "command" });
    expect(BLOCK_REASONS.length).toBeGreaterThan(2);
  });
});
