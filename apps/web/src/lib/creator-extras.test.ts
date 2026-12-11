import { describe, expect, it } from "vitest";
import { creatorExtrasSummary, readCreatorExtras } from "./creator-extras.js";

describe("OM120 creator extras summary", () => {
  it("defaults to nothing extra and reads only real booleans", () => {
    expect(readCreatorExtras(undefined)).toEqual({ subtitles: false, description: false });
    expect(readCreatorExtras({ subtitles: true, description: "on" })).toEqual({ subtitles: true, description: false });
  });
  it("always names chapters and adds the chosen extras", () => {
    expect(creatorExtrasSummary({ subtitles: false, description: false })).toBe("Kept with each item: chapters");
    expect(creatorExtrasSummary({ subtitles: true, description: true })).toBe(
      "Kept with each item: chapters, subtitles, description"
    );
  });
});
