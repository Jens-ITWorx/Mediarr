import { describe, expect, it } from "vitest";
import { musicRenditionFilesPath, parseMusicRenditionFiles } from "./music-rendition-files.js";

const albumId = "11111111-1111-4111-8111-111111111111";
const representationId = "22222222-2222-4222-8222-222222222222";
const editionId = "33333333-3333-4333-8333-333333333333";
const page = { offset: 0, limit: 25, sort: "default" as const };
const fixture = () => ({
  version: 1,
  albumId,
  representationId,
  editionId,
  rows: [{ trackId: editionId, disc: 1, number: 1, title: "One", state: "unmapped", file: null }],
  page: { ...page, total: 1, hasMore: false },
});

describe("exact-slot Music inventory boundary", () => {
  it("binds lazy GET paths and parsed pages to the exact album, slot and requested pagination", () => {
    expect(musicRenditionFilesPath(albumId, representationId, page)).toBe(
      `/music/albums/${albumId}/representations/${representationId}/tracks?offset=0&limit=25&sort=default`
    );
    expect(parseMusicRenditionFiles(fixture(), albumId, representationId, page)).toEqual(fixture());
    expect(() => musicRenditionFilesPath("../private", representationId, page)).toThrow();
    expect(() =>
      musicRenditionFilesPath(albumId, representationId, { ...page, limit: 101 })
    ).toThrow();
  });
  it.each([
    { albumId: editionId },
    { representationId: editionId },
    { page: { ...page, total: 1, hasMore: false, sort: "size-desc" } },
    { page: { ...page, total: 1, hasMore: false, offset: 1 } },
    { page: { ...page, total: 2, hasMore: false } },
    { absolutePath: "/private/asset.flac" },
    { canAcquire: true },
  ])("refuses foreign, incoherent or private projections %j", (patch) => {
    expect(() =>
      parseMusicRenditionFiles({ ...fixture(), ...patch }, albumId, representationId, page)
    ).toThrow();
  });
  it.each([
    { state: "registered", file: null },
    { state: "unmapped", file: { id: editionId, fileName: "one.flac", sizeBytes: 1 } },
    { state: "registered", file: { id: editionId, fileName: "/private/one.flac", sizeBytes: 1 } },
    {
      state: "registered",
      file: { id: editionId, fileName: "one.flac", sizeBytes: Number.MAX_SAFE_INTEGER + 1 },
    },
    { state: "downloaded", file: { id: editionId, fileName: "one.flac", sizeBytes: 1 } },
  ])("refuses row authority or malformed files %j", (patch) => {
    const view = fixture();
    expect(() =>
      parseMusicRenditionFiles(
        { ...view, rows: [{ ...view.rows[0], ...patch }] },
        albumId,
        representationId,
        page
      )
    ).toThrow();
  });
});
