import { expect, it } from "vitest";
import { bookReleaseFormat, groupBookReleases } from "./book-release-groups.js";

it("groups recorded format claims once, with desired-format sets first and unknown last", () => {
  const rows = [
    { id: "unknown", evidence: {} },
    { id: "pdf", evidence: { releaseFormats: ["pdf"] } },
    { id: "multi", evidence: { releaseFormats: ["pdf", "epub", "epub"] } },
    { id: "epub", evidence: { releaseFormats: ["epub"] } },
  ];
  const groups = groupBookReleases(rows, "epub");
  expect(groups.map(group => [group.format, group.desired])).toEqual([
    ["EPUB", true], ["EPUB / PDF", true], ["PDF", false], [null, false],
  ]);
  expect(groups.flatMap(group => group.candidates).map(row => row.id).sort()).toEqual(rows.map(row => row.id).sort());
});

it("does not guess from titles, requested format or malformed provider evidence", () => {
  expect(bookReleaseFormat(undefined)).toBeNull();
  expect(bookReleaseFormat({ desiredFormat: "epub", parsedTitle: "EPUB", releaseFormats: [] })).toBeNull();
  expect(bookReleaseFormat({ releaseFormats: ["epub", "mp3"] })).toBeNull();
  expect(bookReleaseFormat({ releaseFormats: "pdf" })).toBeNull();
  expect(groupBookReleases([{ evidence: { releaseFormats: ["epub"] } }], "unrecognized")[0]?.desired).toBe(false);
});
