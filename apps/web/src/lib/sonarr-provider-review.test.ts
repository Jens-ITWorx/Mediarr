import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { RadarrLinksRules, SonarrProviderReviewList } from "../components/RadarrLinksRules.js";
import { parseSonarrProviderReview, SONARR_PROVIDER_REVIEW_LIMIT } from "./sonarr-provider-review.js";

describe("exact Sonarr provider review selection", () => {
  it("preserves exact paths and associates them with the chosen operation", () => {
    expect(parseSonarrProviderReview(
      "/Series/First Episode.mkv\r\n\r\n/Series/Path With Trailing Space.mkv ",
      "/Series/Existing.mkv",
      "/Series/Wrong Episode.mkv",
    )).toEqual({
      selections: [
        { path: "/Series/First Episode.mkv", disposition: "link" },
        { path: "/Series/Path With Trailing Space.mkv ", disposition: "link" },
        { path: "/Series/Existing.mkv", disposition: "retain" },
        { path: "/Series/Wrong Episode.mkv", disposition: "rebind" },
      ],
    });
  });

  it("rejects empty and duplicate selections before sending a preview", () => {
    expect(parseSonarrProviderReview(" \n\r\n", "")).toEqual({ error: "empty" });
    expect(parseSonarrProviderReview("/Series/Same.mkv", "/Series/Same.mkv"))
      .toEqual({ error: "duplicate" });
    expect(parseSonarrProviderReview("", "/Series/Same.mkv", "/Series/Same.mkv"))
      .toEqual({ error: "duplicate" });
  });

  it("applies one cap across all three operations", () => {
    const paths = Array.from({ length: SONARR_PROVIDER_REVIEW_LIMIT - 2 }, (_, index) => `/Series/Episode ${index}.mkv`).join("\n");
    const rebind = "/Series/Correction.mkv";
    expect(parseSonarrProviderReview(paths, "/Series/Existing.mkv", rebind))
      .toHaveProperty("selections.length", SONARR_PROVIDER_REVIEW_LIMIT);
    expect(parseSonarrProviderReview(paths, "/Series/Existing.mkv", rebind + "\n/Series/Extra.mkv"))
      .toEqual({ error: "limit" });
  });

  it("keeps provider review opt-in and available only for Sonarr", () => {
    const sonarr = renderToStaticMarkup(createElement(RadarrLinksRules, { source: "sonarr" }));
    expect(sonarr).toContain('<option value="links" selected="">');
    expect(sonarr).toContain('<option value="metadata">');
    expect(sonarr).toContain('<option value="provider">');
    expect(sonarr).not.toContain('name="sonarr-provider-link-paths"');
    expect(sonarr).not.toContain('name="sonarr-provider-rebind-paths"');

    const radarr = renderToStaticMarkup(createElement(RadarrLinksRules));
    expect(radarr).not.toContain('<option value="provider">');
  });

  it("shows the current and proposed episode IDs on a correction preview", () => {
    const html = renderToStaticMarkup(createElement(SonarrProviderReviewList, {
      rows: [
        { path: "/Series/Wrong Episode.mkv", disposition: "rebind", previousEpisodeId: "episode-old", episodeIds: ["episode-new"] },
        { path: "/Series/Existing.mkv", disposition: "retain", episodeIds: ["episode-confirmed"] },
        { path: "/Series/New.mkv", disposition: "link", episodeIds: ["episode-linked"] },
      ],
    }));
    expect(html).toContain("Correct wrong episode link");
    expect(html).toContain("Current episode ID episode-old · Proposed episode ID episode-new");
    expect(html).toContain("Confirm existing episode link");
    expect(html).toContain("Create episode link");
  });
});
