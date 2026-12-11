import { describe, expect, it } from "vitest";
import { rootFolderCards } from "./root-folder-cards.js";

const GiB = 1024 ** 3;

describe("VI069 root folder cards", () => {
  it("puts low and unreadable roots first and never invents space or counts", () => {
    const cards = rootFolderCards([
      { id: "a", path: "/data/movies", label: "Movies", domain: "movie", freeBytes: 2000 * GiB, totalBytes: 4000 * GiB, titleCount: 1581 },
      { id: "b", path: "/data/tv", label: "", domain: "series", freeBytes: 1 * GiB, totalBytes: 4000 * GiB },
      { id: "c", path: "/gone", label: "Gone", domain: "movie", freeBytes: null, totalBytes: null, titleCount: 3 },
    ]);
    expect(cards.map((card) => card.id)).toEqual(["b", "c", "a"]);
    expect(cards[0]).toMatchObject({ label: "/data/tv", low: true, titleCount: 0 });
    expect(cards[1]).toMatchObject({ unreadable: true, low: false });
    expect(cards[2]).toMatchObject({ titleCount: 1581, unreadable: false });
  });
});
