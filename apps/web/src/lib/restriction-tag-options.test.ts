import { describe, expect, it } from "vitest";
import { filterRestrictionTags, parseRestrictionTagOptions, selectedRestrictionTag } from "./restriction-tag-options.js";

describe("named restriction tag evidence", () => {
  it("keeps actual zero usage distinct from missing counts on older servers", () => {
    expect(parseRestrictionTagOptions({ tags: [{ id: 14, label: "Kids", titleCount: 0 }, { id: 19, label: "Archived import" }], tagsTruncated: false })).toEqual({
      tags: [{ id: 14, label: "Kids", titleCount: 0 }, { id: 19, label: "Archived import", titleCount: null }], tagsTruncated: false,
    });
  });
  it("distinguishes a valid empty catalog from incomplete or malformed catalog evidence", () => {
    expect(parseRestrictionTagOptions({ tags: [], tagsTruncated: false })).toEqual({ tags: [], tagsTruncated: false });
    for (const value of [null, {}, { tags: [] }, { tags: null, tagsTruncated: false },
      { tags: [{ id: 1, label: "A" }, { id: 1, label: "B" }], tagsTruncated: false },
      ...[0, -1, 1.5, "14"].map(id => ({ tags: [{ id, label: "Kids" }], tagsTruncated: false })),
      ...[-1, 1.5, "3", Number.NaN].map(titleCount => ({ tags: [{ id: 14, label: "Kids", titleCount }], tagsTruncated: false })),
      { tags: [{ id: 14, label: " " }], tagsTruncated: false }]) expect(parseRestrictionTagOptions(value)).toBeNull();
  });
  it("retains explicit truncation instead of pretending search covers all tags", () => {
    const tags = Array.from({ length: 1000 }, (_, i) => ({ id: i + 1, label: `Tag ${i + 1}`, titleCount: 0 }));
    expect(parseRestrictionTagOptions({ tags, tagsTruncated: true })?.tagsTruncated).toBe(true);
    expect(parseRestrictionTagOptions({ tags: [...tags, { id: 1001, label: "Too many", titleCount: 0 }], tagsTruncated: true })).toBeNull();
  });
  it("searches actual names case/accent-insensitively without treating numeric text as an ID", () => {
    const tags = [{ id: 14, label: "Kids", titleCount: 2 }, { id: 19, label: "Séries françaises", titleCount: 3 }];
    const before = structuredClone(tags);
    expect(filterRestrictionTags(tags, "  SERIES FRAN  ")).toEqual([tags[1]]);
    expect(filterRestrictionTags(tags, "KIDS")).toEqual([tags[0]]);
    expect(filterRestrictionTags(tags, "14")).toEqual([]);
    expect(tags).toEqual(before);
  });
  it("requires an exact known catalog ID; unknown saved IDs stay unavailable, never remapped", () => {
    const tags = [{ id: 14, label: "Kids", titleCount: 2 }];
    expect(selectedRestrictionTag(tags, "14")).toEqual(tags[0]);
    for (const value of ["", "Kids", "014", "19", "14 "]) expect(selectedRestrictionTag(tags, value)).toBeUndefined();
    expect(selectedRestrictionTag(undefined, "14")).toBeUndefined();
  });
});
