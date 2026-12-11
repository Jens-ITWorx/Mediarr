import { describe, expect, it } from "vitest";
import { addDefaultsBodyFor, readAddDefaultsSettings } from "./add-defaults-settings.js";
import { fromSettingsDefaults } from "./add-defaults.js";

const MODES = ["all", "future", "none"];

describe("Settings-managed add defaults (ST019)", () => {
  it("reads both domains and ignores unknown values", () => {
    const read = readAddDefaultsSettings({ defaults: { movie: { minimumAvailability: "released", monitored: false, junk: 1 }, series: { monitorMode: "bogus", seriesType: "anime" } } });
    expect(read.movie).toEqual({ minimumAvailability: "released", monitored: false });
    expect(read.series).toEqual({ seriesType: "anime" });
    expect(readAddDefaultsSettings(null)).toEqual({ movie: {}, series: {} });
  });

  it("sends only the fields that belong to the domain", () => {
    expect(addDefaultsBodyFor("movie", { setupId: "s", monitorMode: "none" })).toEqual({ setupId: "s", monitored: true, minimumAvailability: "released" });
    expect(addDefaultsBodyFor("series", {})).toEqual({ setupId: null, monitored: true, monitorMode: "all", seriesType: "standard" });
  });

  it("maps the setup to the Add title profile choice and validates the rest", () => {
    expect(fromSettingsDefaults({ setupId: "setup-1", monitorMode: "future", monitored: false }, MODES)).toEqual({ profileId: "setup-1", monitorMode: "future", monitored: false });
    expect(fromSettingsDefaults({ setupId: null, monitorMode: "pilot" }, MODES)).toEqual({});
    expect(fromSettingsDefaults("nope", MODES)).toEqual({});
  });
});
