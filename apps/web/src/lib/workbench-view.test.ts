import { describe, expect, it } from "vitest";
import { pathDiff, preferredRoot, reclaimableOrphans, unpackOutputChip, workbenchOrigin } from "./workbench-view.js";

const changed = (segments: { text: string; changed: boolean }[]) =>
  segments.filter((segment) => segment.changed).map((segment) => segment.text);

describe("path diff (OP097)", () => {
  it("marks only the segments that change", () => {
    const diff = pathDiff("/data/downloads/Dune.2021/Dune.mkv", "/data/movies/Dune (2021)/Dune.mkv");
    expect(changed(diff.from)).toEqual(["downloads", "Dune.2021"]);
    expect(changed(diff.to)).toEqual(["movies", "Dune (2021)"]);
  });

  it("marks a renamed file and leaves equal paths plain", () => {
    expect(changed(pathDiff("/a/b/x.mkv", "/a/b/y.mkv").to)).toEqual(["y.mkv"]);
    expect(changed(pathDiff("/a/b", "/a/b").to)).toEqual([]);
  });
});

describe("unpack output chip (OP099)", () => {
  it("gives every state an icon and a word", () => {
    expect(unpackOutputChip("declared-missing")).toMatchObject({ icon: "help", label: "Missing" });
    expect(unpackOutputChip("undeclared")).toMatchObject({ tone: "danger", label: "Extra" });
    expect(unpackOutputChip("something-new").label).toBe("something-new");
  });
});

describe("reclaimable orphans (OP103)", () => {
  it("adds up the reviewable candidates only", () => {
    expect(
      reclaimableOrphans([
        { ready: true, sizeBytes: 100 },
        { ready: false, sizeBytes: 900 },
        { ready: true, sizeBytes: 50 },
      ])
    ).toEqual({ count: 2, bytes: 150 });
  });
});

describe("workbench origin (OP094)", () => {
  it("links back to the Activity item it came from", () => {
    expect(workbenchOrigin("?mode=repair&ref=grab%3A1")).toEqual({
      mode: "repair",
      ref: "grab:1",
      backHref: "/activity?tab=attention&open=grab%3A1",
    });
    expect(workbenchOrigin("?mode=other&ref=x")).toBeNull();
    expect(workbenchOrigin("")).toBeNull();
  });
});

describe("preferred root (OP100)", () => {
  it("returns the stored root only while it still exists", () => {
    const roots = [{ id: "downloads" }, { id: "movies" }];
    expect(preferredRoot("movies", roots)).toEqual({ id: "movies" });
    expect(preferredRoot("gone", roots)).toBeNull();
    expect(preferredRoot(null, roots)).toBeNull();
  });
});
