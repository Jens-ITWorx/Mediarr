import { describe, expect, it } from "vitest";
import { placeSpecials } from "./series-specials.js";

const ep = (identityId: string, episodeNumber: number, airDate: string | null, title: string | null = null) => ({
  identityId,
  episodeNumber,
  airDate,
  title,
});

const seasons = [
  {
    seasonNumber: 0,
    episodes: [
      ep("xmas", 1, "2019-12-24", "Christmas special"),
      ep("pilot", 2, "2018-01-01", "Unaired pilot"),
      ep("undated", 3, null),
      ep("finale-special", 4, "2021-06-01"),
    ],
  },
  {
    seasonNumber: 1,
    episodes: [ep("s1e1", 1, "2019-10-01"), ep("s1e2", 2, "2019-12-17"), ep("s1e3", 3, "2020-01-07")],
  },
  { seasonNumber: 2, episodes: [ep("s2e1", 1, "2021-03-01"), ep("s2e2", 2, "2021-03-08")] },
];

describe("FS095 specials in their chronological place", () => {
  it("puts a special after the last episode that aired before it", () => {
    const placed = placeSpecials(seasons);
    expect(placed.get(1)).toEqual([{ special: seasons[0]!.episodes[0], afterEpisodeNumber: 2 }]);
    expect(placed.get(2)).toEqual([{ special: seasons[0]!.episodes[3], afterEpisodeNumber: 2 }]);
  });

  it("leaves undated specials and ones before the first season only in season 0", () => {
    const all = [...placeSpecials(seasons).values()].flat().map((entry) => entry.special.identityId);
    expect(all).not.toContain("pilot");
    expect(all).not.toContain("undated");
  });

  it("does nothing without a season 0", () => {
    expect(placeSpecials(seasons.slice(1)).size).toBe(0);
  });
});
