import { expect, it } from "vitest";
import { readSelectedEpisodeOrder, readSeriesEpisodeOrder, readSeriesEpisodeOrderOptions, readSeriesEpisodeOrderPreview, type SeriesOrderView } from "./series-episode-order.js";
const id = "11111111-2222-4333-8444-555555555555", now = Date.parse("2026-11-16T10:00:00Z");
const view: SeriesOrderView = {
  revision: "a".repeat(64), selected: { kind: "absolute", providerOrderId: "actual-provider-id" }, status: "selected",
  counts: { episodes: 1, mapped: 1, changed: 1, unmapped: 0 },
  examples: [{ episodeId: id, providerEpisodeId: "101", from: { season: 1, episode: 3, absolute: null }, to: { season: null, episode: 1, absolute: 1 } }], reviewReasons: [],
};
it("accepts a bounded identity-mapped absolute preview and rejects stale or wrong-choice receipts", () => {
  const preview = { ...view, expectedRevision: view.revision, previewToken: id, canApply: true, expiresAt: new Date(now + 600_000).toISOString() };
  expect(readSeriesEpisodeOrderPreview(preview, view.selected, now)?.canApply).toBe(true);
  expect(readSeriesEpisodeOrderPreview(preview, { kind: "aired", providerOrderId: null }, now)).toBeNull();
  expect(readSeriesEpisodeOrderPreview(preview, view.selected, now + 600_000)).toBeNull();
  expect(readSeriesEpisodeOrderPreview({ ...preview, expectedRevision: "b".repeat(64) }, view.selected, now)).toBeNull();
  expect(readSeriesEpisodeOrderPreview({ ...preview, reviewReasons: ["unmapped-canonical-episodes"] }, view.selected, now)).toBeNull();
  expect(readSeriesEpisodeOrderPreview({ ...preview, counts: { episodes: 2, mapped: 1, changed: 1, unmapped: 1 } }, view.selected, now)).toBeNull();
});
it("does not accept fake absolute season zero, duplicate examples or invented provider options", () => {
  expect(readSeriesEpisodeOrder(view)?.examples[0]?.to.season).toBeNull();
  expect(readSeriesEpisodeOrder({ ...view, examples: [{ ...view.examples[0], to: { season: 0, episode: 1, absolute: 1 } }] })).toBeNull();
  expect(readSeriesEpisodeOrder({ ...view, examples: [...view.examples, ...view.examples] })).toBeNull();
  expect(readSeriesEpisodeOrder({ ...view, counts: { ...view.counts, unmapped: 1 } })).toBeNull();
  expect(readSeriesEpisodeOrderOptions({ provider: "tmdb", options: [] })?.options).toEqual([]);
  expect(readSeriesEpisodeOrderOptions({ provider: "tmdb", options: [{ kind: "guessed", providerOrderId: "id", name: "Guess", episodeCount: 1, groupCount: 1 }] })).toBeNull();
});
it("keeps effective numbering separate and unknown when its shape cannot be proven", () => {
  expect(readSelectedEpisodeOrder({ kind: "absolute", season: null, episode: 23, absolute: 23 })?.absolute).toBe(23);
  expect(readSelectedEpisodeOrder({ kind: "absolute", season: 0, episode: 23, absolute: 23 })).toBeNull();
  expect(readSelectedEpisodeOrder({ kind: "dvd", season: 0, episode: 1, absolute: null })?.season).toBe(0);
  expect(readSelectedEpisodeOrder(null)).toBeNull();
});
