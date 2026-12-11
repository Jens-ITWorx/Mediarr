import { describe, expect, it } from "vitest";
import { bulkAcceptable, matchConfidence, normaliseGameTitle, rankCandidates, releaseYear, type IgdbCandidate } from "./igdb-review.js";

const candidate = (id: number, name: string, date?: number): IgdbCandidate => ({
  id,
  name,
  platforms: [{ id: 19, name: "SNES" }],
  ...(date === undefined ? {} : { first_release_date: date }),
  posterUrl: `https://images.igdb.com/${id}.jpg`,
  reviewToken: `token-${id}`,
});

describe("IGDB review", () => {
  it("normalises region tags, articles and punctuation", () => {
    expect(normaliseGameTitle("The Legend of Zelda: A Link to the Past (USA) [!]")).toBe("legend of zelda link to past");
    expect(normaliseGameTitle("Mario & Luigi")).toBe("mario and luigi");
  });

  it("scores equal titles 100 and unrelated ones low", () => {
    expect(matchConfidence("Super Metroid (Europe)", "Super Metroid")).toBe(100);
    expect(matchConfidence("Super Metroid", "Metroid Fusion")).toBeLessThan(70);
    expect(matchConfidence("", "x")).toBe(0);
  });

  it("ranks best first and reads the release year", () => {
    const ranked = rankCandidates("Super Metroid", [candidate(1, "Metroid Fusion"), candidate(2, "Super Metroid", 765158400)]);
    expect(ranked[0]?.candidate.id).toBe(2);
    expect(releaseYear(ranked[0]!.candidate)).toBe(1994);
    expect(releaseYear(candidate(3, "x"))).toBeNull();
  });

  it("bulk-accepts only clear matches at or above the threshold", () => {
    const clear = rankCandidates("Super Metroid", [candidate(2, "Super Metroid"), candidate(1, "Metroid Fusion")]);
    const twin = rankCandidates("Tetris", [candidate(4, "Tetris"), candidate(5, "Tetris")]);
    const weak = rankCandidates("Tetris Attack", [candidate(6, "Puzzle League")]);
    const proposals = new Map([
      ["a", { ranked: clear, chosen: 0 }],
      ["b", { ranked: twin, chosen: 0 }],
      ["c", { ranked: weak, chosen: 0 }],
    ]);
    expect(bulkAcceptable(proposals).map((item) => [item.gameId, item.candidate.id])).toEqual([["a", 2]]);
  });
});
