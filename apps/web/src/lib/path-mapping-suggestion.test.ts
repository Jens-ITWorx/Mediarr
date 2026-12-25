import { describe, expect, it } from "vitest";
import { placeSuggestion, suggestPathMapping, suggestionsFromObserved } from "./path-mapping-suggestion.js";

describe("suggestPathMapping (SN069)", () => {
  it("maps a container path onto the host share that holds a root folder", () => {
    expect(suggestPathMapping("/data/torrents/movies", ["/mnt/user/data/media/movies"])).toEqual({
      remotePrefix: "/data",
      localPrefix: "/mnt/user/data",
      rootPath: "/mnt/user/data/media/movies",
      matchedSegments: 1,
    });
  });

  it("prefers the longest shared run across several roots", () => {
    const suggestion = suggestPathMapping("/examplemedia/downloads/complete", [
      "/mnt/user/examplemedia/movies",
      "/srv/nas/examplemedia/downloads",
    ]);
    expect(suggestion).toMatchObject({ remotePrefix: "/examplemedia/downloads", localPrefix: "/srv/nas/examplemedia/downloads", matchedSegments: 2 });
  });

  it("returns nothing when the paths share no leading segment", () => {
    expect(suggestPathMapping("/downloads/complete", ["/mnt/user/examplemedia/movies"])).toBeNull();
  });

  it("returns nothing when both sides already use the same path", () => {
    expect(suggestPathMapping("/data/torrents", ["/data/media/movies"])).toBeNull();
  });

  it("returns nothing for relative, empty or traversing paths", () => {
    expect(suggestPathMapping("downloads/movies", ["/mnt/downloads"])).toBeNull();
    expect(suggestPathMapping("", ["/mnt/downloads"])).toBeNull();
    expect(suggestPathMapping("/", ["/mnt/downloads"])).toBeNull();
    expect(suggestPathMapping("/data/../etc", ["/mnt/data"])).toBeNull();
    expect(suggestPathMapping("/data/x", ["relative/data"])).toBeNull();
  });

  it("handles a Windows client against a POSIX root, ignoring case on the Windows side", () => {
    expect(suggestPathMapping("D:\\ExampleMEDIA\\Downloads", ["/mnt/user/examplemedia/movies"])).toMatchObject({
      remotePrefix: "D:\\ExampleMEDIA",
      localPrefix: "/mnt/user/examplemedia",
    });
  });

  it("does not suggest a mapping that is already configured", () => {
    expect(
      suggestPathMapping("/data/torrents/movies", ["/mnt/user/data/media"], [
        { remotePrefix: "/data/", localPrefix: "/mnt/user/data" },
      ])
    ).toBeNull();
  });

  it("ignores trailing separators and repeated slashes", () => {
    expect(suggestPathMapping("/data//torrents/", ["/mnt/user/data/"])).toMatchObject({
      remotePrefix: "/data",
      localPrefix: "/mnt/user/data",
    });
  });

  it("does not repeat a mapping that differs from a configured one only by a trailing separator", () => {
    expect(
      suggestPathMapping("/data/torrents", ["/mnt/user/data/media"], [
        { remotePrefix: "/data", localPrefix: "/mnt/user/data/" },
      ])
    ).toBeNull();
  });
});

describe("suggestionsFromObserved (ST053)", () => {
  const roots = ["/mnt/user/data/media/movies", "/mnt/user/data/media/tv"];

  it("proposes one mapping per distinct suggestion from unmapped running downloads", () => {
    const result = suggestionsFromObserved(
      [
        { remotePath: "/data/torrents/movies", jobs: 3, check: "unmapped" },
        { remotePath: "/data/torrents/tv", jobs: 2, check: "unreachable" },
        { remotePath: "/srv/elsewhere", jobs: 1, check: "unmapped" },
        { remotePath: "/data/ok", jobs: 9, check: "ok" },
      ],
      roots
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toMatchObject({
      remotePath: "/data/torrents/movies",
      jobs: 5,
      suggestion: { remotePrefix: "/data", localPrefix: "/mnt/user/data" },
    });
  });

  it("skips folders that are reachable and mappings already in the form", () => {
    expect(suggestionsFromObserved([{ remotePath: "/data/x", jobs: 1, check: "ok" }], roots)).toEqual([]);
    expect(
      suggestionsFromObserved([{ remotePath: "/data/x", jobs: 1, check: "unmapped" }], roots, [
        { remotePrefix: "/data", localPrefix: "/mnt/user/data" },
      ])
    ).toEqual([]);
  });

  it("puts the more certain suggestion first and never counts negative jobs", () => {
    const result = suggestionsFromObserved(
      [
        { remotePath: "/data/x", jobs: -4, check: "unmapped" },
        { remotePath: "/media/tv/show", jobs: 1, check: "unmapped" },
      ],
      roots
    );
    expect(result.map((entry) => entry.suggestion.remotePrefix)).toEqual(["/media/tv", "/data"]);
    expect(result[1]!.jobs).toBe(0);
  });
});

describe("placeSuggestion (ST053)", () => {
  const empty = { remotePrefix: "", localPrefix: "" };
  const s = { remotePrefix: "/data", localPrefix: "/mnt/user/data" };

  it("fills an empty primary mapping first", () => {
    expect(placeSuggestion({ primary: empty, additional: [] }, s)).toEqual({ primary: s, additional: [] });
  });

  it("then fills an empty extra row, else adds one", () => {
    const primary = { remotePrefix: "/downloads", localPrefix: "/mnt/downloads" };
    expect(placeSuggestion({ primary, additional: [empty] }, s)).toEqual({ primary, additional: [s] });
    expect(placeSuggestion({ primary, additional: [] }, s)).toEqual({ primary, additional: [s] });
  });

  it("returns null when the mapping is already there or the form is full", () => {
    expect(placeSuggestion({ primary: { remotePrefix: "/data/", localPrefix: "/mnt/user/data" }, additional: [] }, s)).toBeNull();
    const primary = { remotePrefix: "/downloads", localPrefix: "/mnt/downloads" };
    const full = Array.from({ length: 15 }, (_, i) => ({ remotePrefix: `/r${i}`, localPrefix: `/l${i}` }));
    expect(placeSuggestion({ primary, additional: full }, s)).toBeNull();
  });
});
