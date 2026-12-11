import { describe, expect, it } from "vitest";
import { suggestSeriesType } from "./series-type-suggestion.js";

describe("series type suggestion", () => {
  it("suggests anime for Japanese animation", () => {
    expect(suggestSeriesType({ genreIds: [16, 10759], originCountry: ["JP"] })).toEqual({
      type: "anime",
      reason: "animationJapan",
    });
    expect(suggestSeriesType({ genreIds: [16], language: "ja" })?.type).toBe("anime");
  });

  it("suggests daily for talk, news and soaps", () => {
    expect(suggestSeriesType({ genreIds: [10767] })?.type).toBe("daily");
    expect(suggestSeriesType({ genreIds: [10763] })?.type).toBe("daily");
    expect(suggestSeriesType({ genreIds: [10766] })).toEqual({ type: "daily", reason: "soap" });
  });

  it("suggests nothing for western animation or missing facts", () => {
    expect(suggestSeriesType({ genreIds: [16], originCountry: ["US"], language: "en" })).toBeNull();
    expect(suggestSeriesType({})).toBeNull();
  });
});
