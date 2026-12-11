import { describe, expect, it } from "vitest";
import { isSeasonPreviewCurrent, validSeasonPreview } from "./season-selection.js";

describe("explicit Series season preview", () => {
  const preview = {
    configured: true,
    tmdbId: "42",
    seasons: [
      { seasonNumber: 0, name: "Specials", episodeCount: 2 },
      { seasonNumber: 3, name: "Season 3", episodeCount: 8 },
      { seasonNumber: 5, name: "Season 5", episodeCount: 10 },
    ],
  };

  it("accepts only metadata for the currently selected provider identity", () => {
    expect(isSeasonPreviewCurrent(preview, "42")).toBe(true);
    expect(isSeasonPreviewCurrent(preview, "43")).toBe(false);
    expect(isSeasonPreviewCurrent({ ...preview, configured: false }, "42")).toBe(false);
  });

  it("rejects duplicate, negative, unsafe, or unknown counts rather than inventing metadata", () => {
    expect(validSeasonPreview(preview)).toBe(true);
    expect(
      validSeasonPreview({ ...preview, seasons: [...preview.seasons, preview.seasons[1]!] })
    ).toBe(false);
    expect(
      validSeasonPreview({
        ...preview,
        seasons: [{ seasonNumber: -1, name: null, episodeCount: 3 }],
      })
    ).toBe(false);
    expect(
      validSeasonPreview({
        ...preview,
        seasons: [{ seasonNumber: 2, name: null, episodeCount: -1 }],
      })
    ).toBe(false);
  });
});
