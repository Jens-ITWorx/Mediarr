import { expect, it } from "vitest";
import { readMusicBrainzTags, readMusicTagComparisonPage } from "./music-tag-comparisons.js";
const album = "11111111-2222-4333-8444-555555555555", edition = "22222222-2222-4333-8444-555555555555", track = "33333333-2222-4333-8444-555555555555";
const comparison = { status: "recorded", reason: null, releaseMbid: album, recordingMbid: track, fields: [
  { field: "title", current: "Old title", expected: "Provider title", status: "different", managed: true, writable: true },
  { field: "trackNumber", current: "1", expected: "1", status: "match", managed: true, writable: true },
  { field: "albumArtist", current: "Artist", expected: "Various Artists", status: "different", managed: false, writable: false },
] };
it("accepts only exact recorded provider comparisons and never promotes capability to write authority", () => {
  expect(readMusicBrainzTags(comparison)?.fields[2]?.writable).toBe(false);
  expect(readMusicBrainzTags({ ...comparison, releaseMbid: null })).toBeNull();
  expect(readMusicBrainzTags({ ...comparison, status: "stale", reason: "inspection-stale" })).toBeNull();
  expect(readMusicBrainzTags({ ...comparison, fields: [{ ...comparison.fields[0], status: "match" }, ...comparison.fields.slice(1)] })).toBeNull();
});
it("binds bounded comparison pages to exact album, edition and track IDs with honest incomplete coverage", () => {
  const row = { trackId: track, status: "different", differentFields: ["title"], filesInspected: 1, filesTotal: 1, incomplete: false };
  const page = { albumId: album, editionId: edition, tracks: [row], page: { offset: 0, limit: 50, total: 1, hasMore: false }, inspectionBudget: { maxFiles: 100, inspectedFiles: 1, incomplete: false } };
  expect(readMusicTagComparisonPage(page, album, edition, 0)?.tracks[0]?.differentFields).toEqual(["title"]);
  expect(readMusicTagComparisonPage(page, edition, edition, 0)).toBeNull();
  expect(readMusicTagComparisonPage(page, album, edition, 50)).toBeNull();
  expect(readMusicTagComparisonPage({ ...page, tracks: [{ ...row, filesTotal: 2, incomplete: true }] }, album, edition, 0)).toBeNull();
  expect(readMusicTagComparisonPage({ ...page, tracks: [{ ...row, status: "unknown", differentFields: [], filesTotal: 2, incomplete: true }], inspectionBudget: { ...page.inspectionBudget, incomplete: true } }, album, edition, 0)?.tracks[0]?.status).toBe("unknown");
  expect(readMusicTagComparisonPage({ ...page, tracks: [row, row], page: { ...page.page, total: 2 } }, album, edition, 0)).toBeNull();
});
