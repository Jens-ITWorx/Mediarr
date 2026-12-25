import path from "node:path";
import { describe, expect, it } from "vitest";
import { planRenameCompanions } from "./rename-companions.js";

const sourcePath = path.join("library", "Old.Movie.mkv");
const targetPath = path.join("library", "New Movie.mkv");

function preview(names: string[]) {
  return planRenameCompanions({ sourcePath, targetPath, names });
}

describe("read-only rename companion association", () => {
  it("preserves the exact external subtitle suffix and flags", () => {
    expect(preview(["Old.Movie.nl-NL.forced.sdh.srt"])).toEqual([
      expect.objectContaining({
        currentPath: path.join("library", "Old.Movie.nl-NL.forced.sdh.srt"),
        proposedPath: path.join("library", "New Movie.nl-NL.forced.sdh.srt"),
        kind: "subtitle",
        language: "nl-nl",
        forced: true,
        hearingImpaired: true,
        status: "ready",
      }),
    ]);
  });

  it("renames the title's own Kodi artwork with it, never another title's", () => {
    expect(
      preview([
        "Old.Movie-poster.jpg",
        "Old.Movie-fanart2.png",
        "Old.Movie-notes.jpg",
        "Old.Movie2-poster.jpg",
      ])
    ).toEqual([
      expect.objectContaining({
        proposedPath: path.join("library", "New Movie-fanart2.png"),
        kind: "artwork",
        status: "ready",
      }),
      expect.objectContaining({
        proposedPath: path.join("library", "New Movie-poster.jpg"),
        kind: "artwork",
        status: "ready",
      }),
    ]);
  });

  it("does not attach prefix-lookalikes or another video's subtitle", () => {
    expect(preview(["Old.Movie Extended.nl.srt", "Old.Movie2.en.srt", "Other.en.srt"])).toEqual([]);
  });

  it("renames only exact-stem NFO and preserves shared artwork and unknown companions", () => {
    const rows = preview(["Old.Movie.nfo", "poster.jpg", "Old.Movie.notes.txt", "tvshow.nfo"]);
    expect(rows.find((row) => row.kind === "nfo")).toMatchObject({
      proposedPath: path.join("library", "New Movie.nfo"),
      status: "ready",
    });
    expect(rows.find((row) => row.kind === "artwork")).toMatchObject({
      proposedPath: path.join("library", "poster.jpg"),
      status: "preserved",
    });
    expect(rows.find((row) => row.kind === "unknown")).toMatchObject({
      proposedPath: path.join("library", "Old.Movie.notes.txt"),
      status: "preserved",
    });
    expect(rows.some((row) => row.currentPath.endsWith("tvshow.nfo"))).toBe(false);
  });

  it("withholds an unpaired VobSub file and reviews invalid subtitle suffixes", () => {
    expect(preview(["Old.Movie.en.idx"])[0]).toMatchObject({
      proposedPath: null,
      status: "needs_review",
    });
    expect(preview(["Old.Movie.Extended.en.srt"])[0]).toMatchObject({
      proposedPath: null,
      status: "needs_review",
    });
    expect(
      preview(["Old.Movie.en.idx", "Old.Movie.en.sub"]).every((row) => row.status === "ready")
    ).toBe(true);
  });

  it("refuses case-fold target occupants, including occupants outside the associated family", () => {
    expect(preview(["Old.Movie.en.srt", "NEW MOVIE.EN.SRT"])[0]).toMatchObject({
      proposedPath: path.join("library", "New Movie.en.srt"),
      status: "needs_review",
    });
  });

  it("refuses paths masquerading as directory entry names", () => {
    expect(() => preview(["../Old.Movie.en.srt"])).toThrow(/entry name/i);
    expect(() => preview(["sub\\Old.Movie.en.srt"])).toThrow(/entry name/i);
  });

  it("does not reinterpret a case-only rename as safely executable", () => {
    const rows = planRenameCompanions({
      sourcePath,
      targetPath: path.join("library", "old.movie.mkv"),
      names: ["Old.Movie.en.srt"],
    });
    expect(rows[0]).toMatchObject({ status: "needs_review" });
  });

  it("retains unknown companions at their original directory when media moves folders", () => {
    const rows = planRenameCompanions({
      sourcePath,
      targetPath: path.join("another", "New Movie.mkv"),
      names: ["poster.jpg", "Old.Movie.notes.txt"],
    });
    expect(rows.map((row) => row.proposedPath)).toEqual([
      path.join("library", "Old.Movie.notes.txt"),
      path.join("library", "poster.jpg"),
    ]);
    expect(rows.every((row) => row.status === "preserved")).toBe(true);
  });

  it("withholds subtitles claimed by a competing media basename", () => {
    const rows = preview(["Old.Movie.en.mkv", "Old.Movie.en.srt"]);
    expect(rows.find((row) => row.kind === "subtitle")?.status).toBe("needs_review");
    expect(
      preview(["Old.Movie.mp4", "Old.Movie.en.srt"]).find((row) => row.kind === "subtitle")?.status
    ).toBe("needs_review");
  });

  it("withholds both proposed case-fold-equivalent destinations", () => {
    const rows = preview(["Old.Movie.en.srt", "Old.Movie.EN.srt"]);
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.status === "needs_review")).toBe(true);
  });

  for (const extension of ["idx", "sub"]) {
    it(`propagates an occupied ${extension} target to the entire IDX/SUB pair`, () => {
      const rows = preview(["Old.Movie.en.idx", "Old.Movie.en.sub", `New Movie.en.${extension}`]);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.status === "needs_review")).toBe(true);
    });
  }

  it("accepts a complete uppercase IDX/SUB pair", () => {
    const rows = preview(["Old.Movie.en.IDX", "Old.Movie.en.SUB"]);
    expect(rows.every((row) => row.status === "ready")).toBe(true);
  });

  it("does not guess between conflicting language suffixes", () => {
    expect(preview(["Old.Movie.en.fr.srt"])[0]?.status).toBe("needs_review");
    expect(preview(["Old.Movie.en.eng.srt"])[0]?.status).toBe("needs_review");
    expect(preview(["Old.Movie.en.en.srt"])[0]?.status).toBe("ready");
  });

  it("requires review for bare hi instead of claiming Hindi is a hearing-impaired flag", () => {
    expect(preview(["Old.Movie.hi.srt"])[0]?.status).toBe("needs_review");
    expect(preview(["Old.Movie.en.hi.srt"])[0]).toMatchObject({
      status: "ready",
      language: "en",
      hearingImpaired: true,
    });
  });

  it("requires destination evidence for cross-directory proposals", () => {
    const input = {
      sourcePath,
      targetPath: path.join("another", "New Movie.mkv"),
      names: ["Old.Movie.en.srt", "Old.Movie.nfo"],
    };
    expect(planRenameCompanions(input).every((row) => row.status === "needs_review")).toBe(true);
    expect(
      planRenameCompanions({ ...input, targetNames: [] }).every((row) => row.status === "ready")
    ).toBe(true);
    expect(
      planRenameCompanions({ ...input, targetNames: ["NEW MOVIE.EN.SRT"] }).find(
        (row) => row.kind === "subtitle"
      )?.status
    ).toBe("needs_review");
  });
});
