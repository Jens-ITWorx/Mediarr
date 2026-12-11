import { describe, expect, it } from "vitest";
import { creatorFilter, readComicCreatorLibrary, readComicCreators } from "./comic-creators.js";
const issueId = "11111111-1111-4111-8111-111111111111",
  fileId = "22222222-2222-4222-8222-222222222222",
  key = "a".repeat(64);
const limitations = [
  "literal-label-match-no-person-identity",
  "recorded-source-not-live-filesystem",
  "observed-issues-only",
];
const credit = {
  labelKey: key,
  label: "A, B",
  role: "writer",
  sources: [
    {
      kind: "comicinfo",
      reference: "ComicInfo.xml",
      sourceRevision: "b".repeat(64),
      observedAt: "2026-11-16T12:00:00Z",
      fileAssetId: fileId,
    },
  ],
};
const detail = () => ({
  issueId,
  fileAssetId: fileId,
  state: "known",
  credits: [credit],
  sources: [
    { kind: "comicinfo", state: "known" },
    { kind: "comicvine", state: "not-observed" },
  ],
  limitations,
});
const library = () => ({
  labelKey: key,
  role: null,
  label: "A, B",
  items: [
    {
      issueId,
      seriesId: fileId,
      seriesTitle: "Series",
      issueIdentifier: "1",
      title: null,
      credits: [credit],
    },
  ],
  nextCursor: null,
  scanned: 1,
  coverage: "recorded-observations-only",
  limitations,
});
describe("recorded literal comic creator evidence", () => {
  it("retains a compound literal as one label and only accepts the exact issue", () => {
    expect(readComicCreators(detail(), issueId)?.credits.map((row) => row.label)).toEqual(["A, B"]);
    expect(readComicCreators(detail(), fileId)).toBeNull();
  });
  it("does not expose credits from stale, unknown or differently bound file sources", () => {
    expect(readComicCreators({ ...detail(), state: "unknown" }, issueId)).toBeNull();
    expect(readComicCreators({ ...detail(), fileAssetId: null }, issueId)).toBeNull();
    expect(
      readComicCreators(
        {
          ...detail(),
          sources: [
            { kind: "comicinfo", state: "stale" },
            { kind: "comicvine", state: "not-observed" },
          ],
        },
        issueId
      )
    ).toBeNull();
  });
  it("keeps typed filter identity and role exact, without name fallback", () => {
    expect(creatorFilter(key)).toEqual({ labelKey: key, role: null });
    expect(creatorFilter(key, "penciller")).toEqual({ labelKey: key, role: "penciller" });
    expect(creatorFilter("A, B")).toBeNull();
    expect(creatorFilter(key, "artist")).toBeNull();
    expect(readComicCreatorLibrary(library(), key, null)?.items).toHaveLength(1);
    expect(readComicCreatorLibrary(library(), key, "penciller")).toBeNull();
    expect(readComicCreatorLibrary(library(), "c".repeat(64), null)).toBeNull();
  });
  it("accepts bounded empty continuation without claiming full-library absence", () => {
    expect(
      readComicCreatorLibrary(
        { ...library(), label: null, items: [], nextCursor: "opaque-next", scanned: 500 },
        key,
        null
      )?.nextCursor
    ).toBe("opaque-next");
    expect(readComicCreatorLibrary({ ...library(), label: "Other" }, key, null)).toBeNull();
    expect(
      readComicCreatorLibrary({ ...library(), coverage: "all-library" }, key, null)
    ).toBeNull();
  });
});
