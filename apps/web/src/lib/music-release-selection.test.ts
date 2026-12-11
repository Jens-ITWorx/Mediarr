import { describe, expect, it } from "vitest";
import { preselectMusicReleases, selectMusicReleaseType } from "./music-release-selection.js";

describe("Music Add release type selection", () => {
  const groups = [
    { mbid: "album", albumType: "album", inLibrary: false },
    { mbid: "single", albumType: "single", inLibrary: false },
    { mbid: "existing", albumType: "album", inLibrary: true },
  ] as const;
  it("preselects only newly loaded known releases without reversing individual exclusions", () => {
    const first = preselectMusicReleases(new Set(), groups, new Set(["album"]));
    expect([...first]).toEqual(["album"]);
    first.delete("album");
    const next = preselectMusicReleases(first, [{ mbid: "later", albumType: "album", inLibrary: false }], new Set(["album"]));
    expect([...next]).toEqual(["later"]);
    expect([...first]).toEqual([]);
  });
  it("changes only the chosen type and never selects an existing release", () => {
    const initial = new Set(["single"]);
    expect([...selectMusicReleaseType(initial, groups, "album", true)]).toEqual(["single", "album"]);
    expect([...selectMusicReleaseType(new Set(["single", "album"]), groups, "single", false)]).toEqual(["album"]);
    expect([...initial]).toEqual(["single"]);
    expect([...preselectMusicReleases(initial, groups, new Set())]).toEqual(["single"]);
  });
});
