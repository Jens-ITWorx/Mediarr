import { describe, expect, it } from "vitest";
import { mergeQualityGroup, moveQualityGroup, splitQualityGroup } from "./QualityGroupsEditor.js";
describe("quality group editing", () => {
  it("moves equivalent groups intact and merges/splits without changing eligibility or losing qualities", () => {
    const groups = [["a"], ["b", "c"], ["d"]];
    const moved = moveQualityGroup(groups, 1, 1);
    expect(moved).toEqual([["a"], ["d"], ["b", "c"]]);
    const merged = mergeQualityGroup(moved, 2);
    expect(merged).toEqual([["a"], ["d", "b", "c"]]);
    expect(splitQualityGroup(merged, 1)).toEqual([["a"], ["d"], ["b"], ["c"]]);
    expect(groups).toEqual([["a"], ["b", "c"], ["d"]]);
    expect(moveQualityGroup(groups, 0, -1)).toEqual(groups);
  });
});
