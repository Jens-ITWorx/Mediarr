import { describe, expect, it } from "vitest";
import { MOVIE_AVAILABILITY_MAX_ROWS, movieAvailability } from "./tmdb.js";

describe("TMDB release-date availability rows", () => {
  it("keeps the earliest date per release type even when the row cap applies", () => {
    // 40 regions with theatrical + digital rows sort before region ZZ, which holds the only
    // physical date and the earliest digital date.
    const results = Array.from({ length: 40 }, (_, i) => ({
      iso_3166_1: `A${String(i).padStart(2, "0")}`,
      release_dates: [
        { type: 3, release_date: "2026-03-01T00:00:00.000Z" },
        { type: 4, release_date: "2026-09-01T00:00:00.000Z" },
      ],
    }));
    results.push({
      iso_3166_1: "ZZ",
      release_dates: [
        { type: 4, release_date: "2026-05-01T00:00:00.000Z" },
        { type: 5, release_date: "2026-07-01T00:00:00.000Z" },
      ],
    });
    const rows = movieAvailability(results);
    expect(rows.length).toBe(MOVIE_AVAILABILITY_MAX_ROWS);
    expect(rows).toContainEqual({ region: "ZZ", date: "2026-05-01T00:00:00.000Z", type: 4 });
    expect(rows).toContainEqual({ region: "ZZ", date: "2026-07-01T00:00:00.000Z", type: 5 });
    expect(rows.some((r) => r.type === 3)).toBe(true);
  });

  it("returns every row under the cap unchanged", () => {
    const rows = movieAvailability([
      { iso_3166_1: "US", release_dates: [{ type: 3, release_date: "2026-03-01" }] },
    ]);
    expect(rows).toEqual([{ region: "US", date: "2026-03-01", type: 3 }]);
  });
});
