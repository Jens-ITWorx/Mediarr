import { describe, expect, it } from "vitest";
import { forecastLine, parseFreeSpaceForecast } from "./free-space-forecast.js";

describe("parseFreeSpaceForecast", () => {
  it("keeps an absent field absent and rejects malformed evidence", () => {
    expect(parseFreeSpaceForecast(undefined)).toBeUndefined();
    expect(parseFreeSpaceForecast(null)).toBeNull();
    expect(parseFreeSpaceForecast({ state: "filling", samples: 5, spanDays: 4, bytesPerDay: 1, daysUntilFull: -1, fullAt: "x" })).toBeNull();
    expect(parseFreeSpaceForecast({ state: "stable", samples: "5", spanDays: 4, bytesPerDay: 0 })).toBeNull();
  });
  it("accepts each valid state", () => {
    expect(parseFreeSpaceForecast({ state: "insufficient", samples: 1, spanDays: 0, needed: 4 })).toEqual({
      state: "insufficient",
      samples: 1,
      spanDays: 0,
      needed: 4,
    });
    expect(
      parseFreeSpaceForecast({ state: "filling", samples: 5, spanDays: 4, bytesPerDay: 10, daysUntilFull: 3, fullAt: "2026-11-13T00:00:00Z" })
    ).toMatchObject({ state: "filling", daysUntilFull: 3 });
  });
});

describe("forecastLine", () => {
  it("is unavailable without a forecast", () => {
    expect(forecastLine(null).kind).toBe("unavailable");
  });
  it("says there are too few measurements", () => {
    expect(forecastLine({ state: "insufficient", samples: 2, spanDays: 0.5, needed: 4 })).toMatchObject({
      kind: "insufficient",
      samples: 2,
    });
  });
  it("calls a flat trend stable", () => {
    expect(forecastLine({ state: "stable", samples: 9, spanDays: 6, bytesPerDay: 0 }).tone).toBe("success");
  });
  it("colours by days until full", () => {
    const filling = (daysUntilFull: number) =>
      forecastLine({ state: "filling", samples: 9, spanDays: 6, bytesPerDay: 1e9, daysUntilFull, fullAt: "2026-12-01T00:00:00Z" });
    expect(filling(5).tone).toBe("danger");
    expect(filling(30).tone).toBe("warning");
    expect(filling(200).tone).toBe("neutral");
    expect(filling(30)).toMatchObject({ kind: "filling", daysUntilFull: 30, fullAt: "2026-12-01T00:00:00Z" });
  });
});
