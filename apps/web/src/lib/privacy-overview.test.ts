import { describe, expect, it } from "vitest";
import { groupPrivacyFlows, parsePrivacyFlows, privacyCategorySends } from "./privacy-overview.js";

describe("privacy overview per external service (FE124)", () => {
  it("keeps known categories and well-formed rows only", () => {
    const flows = parsePrivacyFlows({
      flows: [
        { category: "metadata", name: "TMDB", kind: "tmdb", active: true },
        { category: "secrets", name: "x", kind: "x", active: true },
        { category: "indexer", name: "Tracker", kind: "torznab" },
      ],
    });
    expect(flows).toEqual([{ category: "metadata", name: "TMDB", kind: "tmdb", active: true }]);
    expect(() => parsePrivacyFlows("<html>")).toThrow();
  });
  it("groups in a fixed order and separates services that are off", () => {
    const groups = groupPrivacyFlows([
      { category: "notification", name: "Discord", kind: "discord", active: false },
      { category: "metadata", name: "TMDB", kind: "tmdb", active: true },
      { category: "metadata", name: "TVDB", kind: "tvdb", active: false },
    ]);
    expect(groups.map((group) => group.category)).toEqual(["metadata", "notification"]);
    expect(groups[0]!.active.map((flow) => flow.name)).toEqual(["TMDB"]);
    expect(groups[0]!.inactive.map((flow) => flow.name)).toEqual(["TVDB"]);
    expect(groups[1]!.active).toEqual([]);
    expect(privacyCategorySends("webPush")).toBeTruthy();
  });
});
