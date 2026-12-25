import { describe, expect, it } from "vitest";
import { subtitleChoiceSummary, type SubtitleItemProfileView } from "./subtitle-profile-choice.js";

const view = (assignment: SubtitleItemProfileView["assignment"]): SubtitleItemProfileView => ({
  kind: "movie",
  id: "m1",
  assignment,
  domainDefault: null,
  profiles: [],
});

describe("subtitle profile per title", () => {
  it("explains where the profile comes from", () => {
    expect(subtitleChoiceSummary(view(null))).toBe("subtitleChoice.followsHint");
    expect(subtitleChoiceSummary(view({ profileId: "p", name: "Dutch", source: "manual" }))).toBe(
      "subtitleChoice.ownHint"
    );
    expect(subtitleChoiceSummary(view({ profileId: "p", name: "Dutch", source: "bazarr" }))).toBe(
      "subtitleChoice.fromBazarr"
    );
  });
});
