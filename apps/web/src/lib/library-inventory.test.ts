import { describe, expect, it } from "vitest";
import { inventoryCsv, inventoryFileName } from "./library-inventory.js";

describe("library inventory export (FE042)", () => {
  it("lists movies with quality, size in GiB and the day they were added", () => {
    const lines = inventoryCsv("movie", [
      { title: "Dune", year: 2021, monitored: true, quality: "Bluray-2160p", sizeBytes: 2 * 1024 ** 3, addedAt: "2026-01-05T10:00:00Z", hasFile: true },
      { title: "Alien", year: 1979, monitored: false, hasFile: false },
    ])
      .trimEnd()
      .split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[1]).toBe("Dune,2021,Bluray-2160p,2.00,2026-01-05,Yes");
    expect(lines[2]).toBe("Alien,1979,No file,,,No");
  });

  it("gives series their episode coverage", () => {
    const line = inventoryCsv("series", [{ title: "Show", year: 2020, monitored: true, episodeCount: 10, episodeFileCount: 7 }])
      .trimEnd()
      .split("\r\n")[1];
    expect(line).toBe("Show,2020,7/10,,,Yes");
  });

  it("names the file after the kind and the day", () => {
    expect(inventoryFileName("series", new Date("2026-11-06T00:00:00Z"))).toBe("mediarr-series-2026-11-06.csv");
  });
});
