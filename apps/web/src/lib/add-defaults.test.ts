import { describe, expect, it } from "vitest";
import { parseAddDefaults } from "./add-defaults.js";

const MODES = ["all", "future", "firstSeason"];

describe("parseAddDefaults (FS048)", () => {
  it("restores the last choices that are still valid", () => {
    expect(
      parseAddDefaults(
        JSON.stringify({
          monitored: false,
          monitorMode: "future",
          seriesType: "anime",
          minimumAvailability: "in_cinemas",
          profileId: "profile-1",
        }),
        MODES
      )
    ).toEqual({
      monitored: false,
      monitorMode: "future",
      seriesType: "anime",
      minimumAvailability: "in_cinemas",
      profileId: "profile-1",
    });
  });

  it("drops unknown, malformed or unreadable values", () => {
    expect(parseAddDefaults(JSON.stringify({ monitorMode: "everything", seriesType: "weekly", monitored: "yes" }), MODES)).toEqual({});
    expect(parseAddDefaults("{not json", MODES)).toEqual({});
    expect(parseAddDefaults(null, MODES)).toEqual({});
    expect(parseAddDefaults("[1,2]", MODES)).toEqual({});
  });
});
