import { describe, expect, it } from "vitest";
import { comicVineVolumeLocator, diffKnownIssues } from "./services/comicKnownIssues.js";

const issue = (n: string, title: string | null = null, id = n) => ({
  externalId: `4000-${id}`,
  issueIdentifier: n,
  title,
});

describe("OM067 known missing comic issues", () => {
  it("lists only provider issues the library lacks, in reading order", () => {
    const diff = diffKnownIssues(
      [issue("3", "Third"), issue("1"), issue("1.5", "Interlude"), issue("2"), issue("Annual 1", " ")],
      ["001", "2"]
    );
    expect(diff.missing.map((m) => m.issueIdentifier)).toEqual(["1.5", "3", "Annual 1"]);
    expect(diff.missing[1]).toEqual({ externalId: "4000-3", issueIdentifier: "3", title: "Third" });
    expect(diff.missing[2]!.title).toBeNull();
    expect(diff).toMatchObject({ knownTotal: 5, inLibrary: 2, unnumbered: 0 });
  });

  it("counts unnumbered provider issues instead of guessing and drops duplicates", () => {
    const diff = diffKnownIssues([issue(""), issue("  "), issue("4", null, "a"), issue("4", null, "b")], []);
    expect(diff.unnumbered).toBe(2);
    expect(diff.missing).toHaveLength(1);
    expect(diff.knownTotal).toBe(1);
  });

  it("accepts only ComicVine volume ids as the locator", () => {
    expect(comicVineVolumeLocator("4050-18166")).toBe("18166");
    expect(comicVineVolumeLocator("18166")).toBe("18166");
    expect(comicVineVolumeLocator("4000-18166")).toBeNull();
    expect(comicVineVolumeLocator(null)).toBeNull();
  });
});
