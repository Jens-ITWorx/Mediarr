import { expect, it } from "vitest";
import {
  musicOrganizationPagePath,
  parseMusicOrganizationPage,
} from "./music-organization-page.js";

const album = "10000000-0000-4000-8000-000000000001";
const file = "10000000-0000-4000-8000-000000000002";
const resourceRef = `album:${album}`;
const revision = "a".repeat(64);
const row = {
  fileAssetId: file,
  currentPath: "/music/old.flac",
  proposedPath: "/music/new.flac",
  status: "ready",
  representation: null,
  quality: null,
  releaseGroup: null,
  warnings: [],
  companions: [],
  companionsTruncated: false,
};
const page = {
  resourceRef,
  previewOnly: true,
  totalFiles: 251,
  truncated: false,
  executionSupported: false,
  page: { offset: 250, nextCursor: null, revision },
  rows: [row],
};
it("binds organization cursor to the reviewed revision", () => {
  const url = new URL(
    musicOrganizationPagePath(resourceRef, file, revision),
    "https://fixture.invalid"
  );
  expect(url.searchParams.get("after")).toBe(file);
  expect(url.searchParams.get("expectedRevision")).toBe(revision);
  expect(() => musicOrganizationPagePath(resourceRef, file, null)).toThrow();
  expect(() => musicOrganizationPagePath("movie:wrong", null, null)).toThrow();
});
it("validates a complete bounded page without turning Linux support into authority", () => {
  expect(parseMusicOrganizationPage(page, resourceRef, revision)).toEqual(page);
  for (const invalid of [
    { ...page, resourceRef: `album:${file}` },
    { ...page, truncated: true },
    { ...page, rows: [] },
    { ...page, rows: [row, row] },
    { ...page, page: { ...page.page, revision: "b".repeat(64) } },
    { ...page, page: { ...page.page, nextCursor: file } },
    { ...page, page: { ...page.page, offset: 251 } },
    { ...page, rows: [{ ...row, companionsTruncated: true }] },
  ])
    expect(() => parseMusicOrganizationPage(invalid, resourceRef, revision)).toThrow();
});
