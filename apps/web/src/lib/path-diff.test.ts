import { describe, expect, it } from "vitest";
import { pathDiff } from "./path-diff.js";

const join = (d: ReturnType<typeof pathDiff>, side: "before" | "after") =>
  d.prefix + (side === "before" ? d.removed : d.added) + d.suffix;

describe("pathDiff (VI072)", () => {
  it("marks only the changed word and keeps both paths intact", () => {
    const before = "/Films/Heat (1995)/Heat.1995.1080p.mkv";
    const after = "/Films/Heat (1995)/Heat (1995) Bluray-1080p.mkv";
    const diff = pathDiff(before, after);
    expect(join(diff, "before")).toBe(before);
    expect(join(diff, "after")).toBe(after);
    expect(diff.prefix).toBe("/Films/Heat (1995)/");
    expect(diff.suffix).toBe(".mkv");
  });

  it("snaps to whole tokens instead of splitting a number", () => {
    const diff = pathDiff("/tv/Show/S01E09 2019.mkv", "/tv/Show/S01E09 2020.mkv");
    expect(diff).toEqual({ prefix: "/tv/Show/S01E09 ", removed: "2019", added: "2020", suffix: ".mkv" });
  });

  it("reports no change for identical paths and handles pure additions", () => {
    expect(pathDiff("/a/b.mkv", "/a/b.mkv")).toEqual({ prefix: "/a/b.mkv", removed: "", added: "", suffix: "" });
    const added = pathDiff("/a/b.mkv", "/a/b.en.mkv");
    expect(join(added, "after")).toBe("/a/b.en.mkv");
    expect(added.removed.length).toBeLessThan(added.added.length);
  });
});
