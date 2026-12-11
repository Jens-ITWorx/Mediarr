import { expect, it } from "vitest";
import { isLetterboxdApplied, letterboxdCsv, letterboxdSelection, readLetterboxdPreview, validLetterboxdFile, letterboxdDiarySchema } from "./letterboxd-import.js";
const id = "11111111-2222-4333-8444-555555555555", now = Date.parse("2026-11-16T12:00:00Z");
function review() { return { previewToken: id, expiresAt: "2026-11-16T12:10:00Z", totalRows: 3, scope: "household-presentation", matches: [{ movieId: id, rows: [2, 3], title: "Movie", year: 2024, sourceKey: "/film/movie/", ratingHalfStars: 7, watchedDate: "2024-02-29", previousRating: null, previousWatchedDate: null }], unresolved: [{ row: 4, title: "Unknown", year: 2025, reason: "unmatched" }] }; }
it("accepts exact one-shot review scope, preserves half-star units and requires complete unique row coverage", () => {
  const view = readLetterboxdPreview(review(), now); expect(view?.matches[0]?.ratingHalfStars).toBe(7);
  expect(readLetterboxdPreview({ ...review(), totalRows: 4 }, now)).toBeNull();
  const duplicate = review(); duplicate.matches[0]!.rows = [2, 2]; expect(readLetterboxdPreview(duplicate, now)).toBeNull();
  expect(readLetterboxdPreview({ ...review(), scope: "retention" }, now)).toBeNull();
  const invalidDate = review(); invalidDate.matches[0]!.watchedDate = "2025-02-29"; expect(readLetterboxdPreview(invalidDate, now)).toBeNull();
});
it("rejects expired or overlong tokens, foreign selection and false success counts", () => {
  expect(readLetterboxdPreview(review(), now + 600_000)).toBeNull(); expect(readLetterboxdPreview(review(), now - 60_000)).toBeNull();
  const view = readLetterboxdPreview(review(), now)!;
  expect(letterboxdSelection(view, new Set())).toBeNull(); expect(letterboxdSelection(view, new Set(["other"]))).toBeNull(); expect(letterboxdSelection(view, new Set([id]))).toEqual([id]);
  expect(isLetterboxdApplied({ imported: 1, scope: "household-presentation" }, 1)).toBe(true); expect(isLetterboxdApplied({ imported: 0, scope: "household-presentation" }, 1)).toBe(false);
  expect(letterboxdDiarySchema.safeParse({ rating: 3.7, watchedDate: null, importedAt: "2026-11-16T12:00:00Z", scope: "household-presentation" }).success).toBe(false);
});
it("bounds file bytes before decoding and excludes watchlist or malformed UTF-8", async () => {
  expect(validLetterboxdFile({ name: "watchlist.csv", size: 40 })).toBe(false); expect(validLetterboxdFile({ name: "ratings.csv", size: 2 * 1024 * 1024 + 1 })).toBe(false); expect(validLetterboxdFile({ name: "ratings.csv", size: 0 })).toBe(false);
  expect(await letterboxdCsv(new File(["Name,Year"], "diary.csv"))).toBe("Name,Year");
  await expect(letterboxdCsv(new File([new Uint8Array([255])], "ratings.csv"))).rejects.toThrow();
});
