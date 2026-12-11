import { describe, expect, it } from "vitest";
import { moveQualityGroupTo, qualityCutoffForGroup, qualityGroupSignature } from "./quality-group-move.js";

describe("quality rank draft ordering", () => {
  const groups = [["SD"], ["HD-WEB", "HD-Disc"], ["UHD"]];
  it("moves any rank intact without dropping, duplicating or mutating equivalent members", () => {
    for (let from = 0; from < groups.length; from++) for (let to = 0; to < groups.length; to++) {
      const moved = moveQualityGroupTo(groups, from, to)!;
      expect(moved[to]).toEqual(groups[from]);
      expect(moved.flat().sort()).toEqual(groups.flat().sort());
      expect(moveQualityGroupTo(moved, to, from)).toEqual(groups);
      expect(moved.every(group => !groups.includes(group))).toBe(true);
    }
    expect(groups).toEqual([["SD"], ["HD-WEB", "HD-Disc"], ["UHD"]]);
  });
  it("refuses incomplete or duplicate membership and invalid insertion positions", () => {
    for (const value of [null, [], [[]], [[""]], [["SD"], ["SD"]]])
      expect(qualityGroupSignature(value)).toBeNull();
    for (const index of [-1, 3, 0.5, NaN, Infinity]) {
      expect(moveQualityGroupTo(groups, index, 0)).toBeNull();
      expect(moveQualityGroupTo(groups, 0, index)).toBeNull();
    }
    expect(moveQualityGroupTo([["SD"], ["SD"]], 0, 1)).toBeNull();
  });
  it("makes a stable snapshot that changes when membership or rank changes", () => {
    expect(qualityGroupSignature(groups.map(group => [...group]))).toBe(qualityGroupSignature(groups));
    expect(qualityGroupSignature(moveQualityGroupTo(groups, 0, 2))).not.toBe(qualityGroupSignature(groups));
    expect(qualityGroupSignature([["SD"], ["HD-Disc", "HD-WEB"], ["UHD"]])).not.toBe(qualityGroupSignature(groups));
  });
});

describe("quality cutoff draft targets", () => {
  const groups = [["SD"], ["HD-WEB", "HD-Disc"], ["UHD"]];
  it("preserves the current equivalent allowed quality and never enables an excluded quality", () => {
    expect(qualityCutoffForGroup(groups, 1, ["HD-WEB", "HD-Disc"], "HD-Disc")).toBe("HD-Disc");
    expect(qualityCutoffForGroup(groups, 1, ["HD-Disc", "UHD"], "UHD")).toBe("HD-Disc");
    expect(qualityCutoffForGroup(groups, 0, ["HD-WEB", "UHD"], "UHD")).toBeNull();
    expect(qualityCutoffForGroup(groups, 2, [], "UHD")).toBeNull();
  });
  it("does not invent a cutoff for malformed groups or an unknown position", () => {
    expect(qualityCutoffForGroup([["SD"], ["SD"]], 0, ["SD"], "SD")).toBeNull();
    expect(qualityCutoffForGroup(groups, -1, ["UHD"], "UHD")).toBeNull();
    expect(qualityCutoffForGroup(groups, 3, ["UHD"], "UHD")).toBeNull();
  });
});
