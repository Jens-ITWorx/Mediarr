import { expect, it } from "vitest";
import { readWishlistCandidates, readWishlistPage, readWishlistPlatforms } from "./game-wishlist.js";
const id = "11111111-1111-4111-8111-111111111111";
it("preserves server-owned platform choices and exact review tokens without fabricating a provider identity", () => {
  expect(readWishlistPlatforms({ platforms: [{ id: "igdb-platform:PC", name: "PC", registered: false }] })).toEqual([{ id: "igdb-platform:PC", name: "PC", registered: false }]);
  expect(readWishlistCandidates({ candidates: [{ reviewToken: id, providerId: 6, title: "Future Game", platforms: [{ id: 6, name: "PC" }], info: { releaseDate: "2030-01-01T00:00:00Z" } }] })?.[0]?.reviewToken).toBe(id);
  expect(readWishlistCandidates({ candidates: [{ reviewToken: "guessed", title: "Game" }] })).toBeNull();
});
it("requires the fileless wishlist read contract and explicit unsupported acquisition evidence", () => {
  const value = { games: [{ id, title: "Game", platformId: "pc", platform: "PC", providerId: "6", monitored: true, releaseDate: null }], offset: 0, limit: 25, hasMore: false, acquisitionSupported: false };
  expect(readWishlistPage(value)?.games[0]?.monitored).toBe(true);
  expect(readWishlistPage({ ...value, acquisitionSupported: true })).toBeNull();
  expect(readWishlistPage({ ...value, games: [{ ...value.games[0], releaseDate: "not-a-date" }] })).toBeNull();
});
