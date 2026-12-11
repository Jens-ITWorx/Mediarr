import { expect, it } from "vitest";
import { subtitleTargetPagination } from "./subtitle-target-page.js";

const first = { fileOffset: 0, targetOffset: 0 };
const page = {
  limit: 50,
  ...first,
  scannedFiles: 1,
  next: { fileOffset: 0, targetOffset: 50 },
  bounded: false,
};
it("continues inside a multilingual file and permits bounded empty-page progress", () => {
  expect(subtitleTargetPagination(page, first)).toEqual(page);
  expect(
    subtitleTargetPagination(
      { ...page, scannedFiles: 50, next: { fileOffset: 50, targetOffset: 0 } },
      first
    ).next
  ).toEqual({ fileOffset: 50, targetOffset: 0 });
  expect(subtitleTargetPagination({ ...page, next: null, bounded: true }, first).bounded).toBe(
    true
  );
});
it("refuses stale, malformed and non-progressing target cursors", () => {
  for (const value of [
    null,
    [],
    {},
    { ...page, limit: 200 },
    { ...page, fileOffset: 1 },
    { ...page, targetOffset: 1 },
    { ...page, scannedFiles: 51 },
    { ...page, scannedFiles: 0 },
    { ...page, next: first },
    { ...page, next: { fileOffset: -1, targetOffset: 1 } },
    { ...page, next: { fileOffset: 0, targetOffset: 64 } },
    { ...page, bounded: true },
    { ...page, bounded: "false" },
    { ...page, next: undefined },
    { ...page, next: { fileOffset: 500, targetOffset: 0 } },
    { ...page, next: { fileOffset: 1, targetOffset: 50 } },
    { ...page, scannedFiles: 2, next: { fileOffset: 1, targetOffset: 0 } },
    { ...page, scannedFiles: 50, next: { fileOffset: 0, targetOffset: 50 } },
  ])
    expect(() => subtitleTargetPagination(value, first)).toThrow(/Unverified/);
});
