import { describe, expect, it } from "vitest";
import {
  addAvailabilityHint,
  availabilityChoiceDate,
  availabilitySummary,
  heroReleaseDates,
} from "./movie-availability.js";

describe("heroReleaseDates (FS021)", () => {
  const base = {
    available: false,
    availableFrom: null,
    reason: "not_yet_released",
    releaseDates: { region: "BE", cinema: "2026-03-18", digital: "2026-06-01", physical: "2026-07-02" },
  } as const;
  it("marks the date the chosen minimum availability waits for", () => {
    expect(
      heroReleaseDates({ ...base, minimumAvailability: "released" })?.map((d) => `${d.kind}:${d.chosen}`)
    ).toEqual(["cinema:false", "digital:true", "physical:false"]);
    expect(
      heroReleaseDates({ ...base, minimumAvailability: "in_cinemas" })?.find((d) => d.chosen)?.kind
    ).toBe("cinema");
    expect(heroReleaseDates({ ...base, minimumAvailability: "announced" })?.some((d) => d.chosen)).toBe(false);
  });
  it("shows nothing without dates", () => {
    expect(heroReleaseDates(null)).toBeNull();
    expect(
      heroReleaseDates({
        ...base,
        minimumAvailability: "released",
        releaseDates: { region: null, cinema: null, digital: null, physical: null },
      })
    ).toBeNull();
  });
});

describe("movie availability summary", () => {
  it("explains when a monitored movie becomes wanted", () => {
    expect(
      availabilitySummary({
        minimumAvailability: "released",
        available: false,
        availableFrom: "2026-11-02",
        reason: "not_yet_released",
      })
    ).toBe("Not wanted until 2026-11-02 (minimum availability: released).");
    expect(
      availabilitySummary({
        minimumAvailability: "in_cinemas",
        available: true,
        availableFrom: "2026-01-01",
        reason: "in_cinemas",
      })
    ).toBe("Available since 2026-01-01 (minimum availability: in cinemas).");
    expect(
      availabilitySummary({
        minimumAvailability: "announced",
        available: true,
        availableFrom: null,
        reason: "announced",
      })
    ).toMatch(/as soon as it is monitored/);
    expect(
      availabilitySummary({
        minimumAvailability: "released",
        available: false,
        availableFrom: null,
        reason: "status_not_released",
      })
    ).toMatch(/Not released yet/);
  });

  it("labels pre-0131 movies as the previous behaviour", () => {
    expect(
      availabilitySummary({
        minimumAvailability: "legacy_status",
        available: true,
        availableFrom: null,
        reason: "legacy_status",
      })
    ).toMatch(/^Previous behaviour \(status only\)/);
  });
});

describe("availability choice date", () => {
  it("says from when, since when or that the date is unknown", () => {
    const today = "2026-11-06";
    expect(
      availabilityChoiceDate(
        { minimumAvailability: "released", available: false, availableFrom: "2027-03-12" },
        today
      )
    ).toMatch(/^Searches from .*2027/);
    expect(
      availabilityChoiceDate(
        { minimumAvailability: "announced", available: true, availableFrom: null },
        today
      )
    ).toBe("Wanted now");
    expect(
      availabilityChoiceDate(
        { minimumAvailability: "in_cinemas", available: true, availableFrom: "2026-01-01" },
        today
      )
    ).toMatch(/^Wanted since/);
    expect(
      availabilityChoiceDate(
        { minimumAvailability: "released", available: false, availableFrom: null },
        today
      )
    ).toBe("Date not known yet");
  });
});

describe("add flow availability hint", () => {
  it("explains each choice with the provider release date when known", () => {
    expect(addAvailabilityHint("announced", "2026-03-12")).toBe(
      "Mediarr may search as soon as it is added."
    );
    expect(addAvailabilityHint("in_cinemas", "2026-03-12")).toMatch(/^Mediarr searches from .*2026/);
    expect(addAvailabilityHint("released", null)).toBe(
      "Mediarr searches once it is out digitally or on disc."
    );
  });
});
