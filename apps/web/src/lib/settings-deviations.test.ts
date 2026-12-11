import { describe, expect, it } from "vitest";
import { deviationCounts, differsFromDefault, onlyChangedSections } from "./settings-deviations.js";

describe("ST007/ST008 settings deviations", () => {
  const response = {
    covered: ["media-management", "users-security", "backup-restore", "download-clients"],
    deviations: [
      { section: "media-management" as const, key: "naming.movieFile", current: "a", standard: "b" },
      { section: "media-management" as const, key: "naming.seriesFolder", current: "c", standard: "d" },
      { section: "users-security" as const, key: "auth.mfaEnforcement", current: "all", standard: "optional" },
    ],
  };
  it("counts deviations per section", () => {
    expect([...deviationCounts(response)]).toEqual([["media-management", 2], ["users-security", 1]]);
    expect(deviationCounts(undefined).size).toBe(0);
  });
  it("keeps only changed sections when asked", () => {
    const sections = [{ id: "media-management" }, { id: "indexers" }, { id: "users-security" }] as const;
    const counts = deviationCounts(response);
    expect(onlyChangedSections(sections, counts, true).map((s) => s.id)).toEqual(["media-management", "users-security"]);
    expect(onlyChangedSections(sections, counts, false)).toHaveLength(3);
  });
  it("treats empty text and null as the same 'none'", () => {
    expect(differsFromDefault("", null)).toBe(false);
    expect(differsFromDefault("03:00", null)).toBe(true);
    expect(differsFromDefault(14, 14)).toBe(false);
  });
});
