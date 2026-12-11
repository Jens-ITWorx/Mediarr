import { describe, expect, it } from "vitest";
import { activeYearsLine, memberLabel, profileSummary, sortedMembers } from "./artist-profile.js";

describe("OM019 artist profile lines", () => {
  it("states active years only as far as they are recorded", () => {
    expect(activeYearsLine({ begin: "1965-01-01", end: "2014", ended: true, type: "Group" })).toContain("1965");
    expect(activeYearsLine({ begin: "1965-01-01", end: "2014", ended: true, type: "Group" })).toContain("2014");
    expect(activeYearsLine({ begin: "1990", end: null, ended: false, type: null })).toContain("1990");
    expect(activeYearsLine({ begin: null, end: null, ended: false, type: null })).toBeNull();
  });
  it("lists current members before former members with their years", () => {
    const members = sortedMembers([
      { mbid: "a", name: "Former", begin: "1990", end: "1995", ended: true },
      { mbid: "b", name: "Current", begin: "1990", end: null, ended: false },
    ]);
    expect(members.map((m) => m.name)).toEqual(["Current", "Former"]);
    expect(memberLabel(members[1]!)).toBe("Former (1990–1995)");
    expect(memberLabel({ mbid: "c", name: "Plain", begin: null, end: null, ended: false })).toBe("Plain");
  });
  it("joins type, origin and years into one summary", () => {
    const summary = profileSummary({
      type: "Group",
      country: "GB",
      area: "London",
      disambiguation: null,
      begin: "1965",
      end: null,
      ended: false,
      tags: [],
      members: [],
      memberOf: [],
    });
    expect(summary.startsWith("Group · London · ")).toBe(true);
  });
});
