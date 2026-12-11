import { describe, expect, it } from "vitest";
import { fillSceneNumbering, fillSeasonFolder, fillSeriesPolicy, fillSeriesType, sonarrSeriesType } from "./series-type.js";

describe("Sonarr series type", () => {
  it("reads only the three Sonarr types", () => {
    expect(sonarrSeriesType("anime")).toBe("anime");
    expect(sonarrSeriesType("daily")).toBe("daily");
    expect(sonarrSeriesType("Anime")).toBe("standard");
    expect(sonarrSeriesType(undefined)).toBe("standard");
  });
  it("fills a missing type and never overwrites or repairs anything else", () => {
    expect(fillSeriesType(null, "anime")).toBe('{"seriesType":"anime"}');
    expect(fillSeriesType("", "daily")).toBe('{"seriesType":"daily"}');
    expect(fillSeriesType('{"monitorSpecials":true}', "anime")).toBe('{"monitorSpecials":true,"seriesType":"anime"}');
    expect(fillSeriesType('{"seriesType":"standard"}', "anime")).toBeNull();
    expect(fillSeriesType("3", "anime")).toBeNull();
    expect(fillSeriesType("{broken", "anime")).toBeNull();
    expect(fillSeriesType(null, "standard")).toBeNull();
  });
  it("fills Sonarr's season-folder-off once, with a type the options editor can read", () => {
    expect(fillSeasonFolder(null, true)).toBeNull();
    expect(fillSeasonFolder(null, false)).toBe('{"seriesType":"standard","seasonFolder":false}');
    expect(fillSeasonFolder('{"monitorMode":"future"}', false)).toBe('{"seriesType":"standard","monitorMode":"future","seasonFolder":false}');
    expect(fillSeasonFolder('{"seriesType":"anime","seasonFolder":true}', false)).toBeNull();
    expect(fillSeasonFolder("3", false)).toBeNull();
    expect(fillSeriesPolicy(null, "anime", false)).toEqual({
      policy: '{"seriesType":"anime","seasonFolder":false}', type: true, seasonFolder: true, sceneNumbering: false,
    });
    expect(fillSeriesPolicy('{"seriesType":"anime"}', "anime", true)).toBeNull();
    expect(fillSeriesPolicy('{"seriesType":"daily"}', "anime", false)).toEqual({
      policy: '{"seriesType":"daily","seasonFolder":false}', type: false, seasonFolder: true, sceneNumbering: false,
    });
  });
  it("fills Sonarr's scene numbering once and never turns it off", () => {
    expect(fillSceneNumbering(null, false)).toBeNull();
    expect(fillSceneNumbering(null, true)).toBe('{"seriesType":"standard","sceneNumbering":true}');
    expect(fillSceneNumbering('{"seriesType":"daily","sceneNumbering":false}', true)).toBeNull();
    expect(fillSeriesPolicy(null, "standard", false, true)).toEqual({
      policy: '{"seriesType":"standard","seasonFolder":false,"sceneNumbering":true}', type: false, seasonFolder: true, sceneNumbering: true,
    });
  });
});
