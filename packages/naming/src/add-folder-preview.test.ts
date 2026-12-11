import { describe, expect, it } from "vitest";
import { NamingEngine } from "./engine.js";

describe("active library folder preview", () => {
  it("uses the active movie and series folder templates", () => {
    const engine = new NamingEngine();
    expect(engine.previewLibraryFolder({ domain: "movie", title: "Arrival", year: 2016 })).toBe(
      "Arrival (2016)"
    );
    expect(engine.previewLibraryFolder({ domain: "series", title: "Dark", year: 2017 })).toBe(
      "Dark"
    );
  });

  it("uses configured folder templates and sanitization", () => {
    const engine = new NamingEngine({
      templates: { movieFolder: "{MovieTitle} [{TmdbId}]", seriesFolder: "{SeriesTitle} ({Year})" },
    });
    expect(
      engine.previewLibraryFolder({ domain: "movie", title: "A: B", year: 2020, tmdbId: "42" })
    ).toBe("A - B [42]");
    expect(engine.previewLibraryFolder({ domain: "series", title: "Show", year: 2021 })).toBe(
      "Show (2021)"
    );
  });

  it("returns unknown when the active template needs facts absent from Add intent", () => {
    const engine = new NamingEngine({
      templates: {
        movieFolder: "{MovieTitle} - {Edition}",
        seriesFolder: "{SeriesTitle} - {Season:00}",
      },
    });
    expect(
      engine.previewLibraryFolder({ domain: "movie", title: "Arrival", year: 2016 })
    ).toBeNull();
    expect(engine.previewLibraryFolder({ domain: "series", title: "Dark", year: 2017 })).toBeNull();
  });
});
