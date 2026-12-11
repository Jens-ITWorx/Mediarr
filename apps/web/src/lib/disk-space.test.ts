import { describe, expect, it } from "vitest";
import { diskSpace, titleFolderPreview } from "./disk-space.js";

const TB = 1000 ** 4;

describe("disk space (VI061)", () => {
  it("reports used share and low space", () => {
    expect(diskSpace(1 * TB, 4 * TB)).toEqual({ freeBytes: TB, totalBytes: 4 * TB, usedFraction: 0.75, low: false });
    expect(diskSpace(0.2 * TB, 4 * TB)?.low).toBe(true);
    expect(diskSpace(10 * 1000 ** 3, null)).toMatchObject({ usedFraction: null, low: true });
  });
  it("says nothing about an unknown disk", () => {
    expect(diskSpace(null, 4 * TB)).toBeNull();
    expect(diskSpace(undefined, undefined)).toBeNull();
    expect(diskSpace(Number.NaN, 4 * TB)).toBeNull();
  });
  it("previews the title folder under the root label", () => {
    expect(titleFolderPreview("Films", "Dune", 1984)).toBe("Films/Dune (1984)/");
    expect(titleFolderPreview("Series", "Who: Am  I?", null)).toBe("Series/Who Am I/");
  });
});
