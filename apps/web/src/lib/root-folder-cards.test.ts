import { describe, expect, it } from "vitest";
import {
  ROOT_FOLDER_DOMAINS,
  rootFolderAddCheck,
  rootFolderCards,
  rootFolderCreateBody,
  suggestRootFolderLabel,
} from "./root-folder-cards.js";

const GiB = 1024 ** 3;

describe("VI069 root folder cards", () => {
  it("puts low and unreadable roots first and never invents space or counts", () => {
    const cards = rootFolderCards([
      { id: "a", path: "/data/movies", label: "Movies", domain: "movie", freeBytes: 2000 * GiB, totalBytes: 4000 * GiB, titleCount: 1581 },
      { id: "b", path: "/data/tv", label: "", domain: "series", freeBytes: 1 * GiB, totalBytes: 4000 * GiB },
      { id: "c", path: "/gone", label: "Gone", domain: "movie", freeBytes: null, totalBytes: null, titleCount: 3 },
    ]);
    expect(cards.map((card) => card.id)).toEqual(["b", "c", "a"]);
    expect(cards[0]).toMatchObject({ label: "/data/tv", low: true, titleCount: 0, domain: "series" });
    expect(cards[1]).toMatchObject({ unreadable: true, low: false });
    expect(cards[2]).toMatchObject({ titleCount: 1581, unreadable: false });
  });
});

describe("adding a root folder", () => {
  it("suggests a label from the last path segment", () => {
    expect(suggestRootFolderLabel("/mnt/user/ExampleMedia/Movies/")).toBe("Movies");
    expect(suggestRootFolderLabel("D:\\Media\\Series")).toBe("Series");
    expect(suggestRootFolderLabel("x".repeat(80))).toHaveLength(64);
  });

  it("never adds a missing path and asks first for one Mediarr cannot write to", () => {
    expect(rootFolderAddCheck({ exists: false, writable: false })).toBe("missing");
    expect(rootFolderAddCheck({ exists: true, writable: false })).toBe("not_writable");
    expect(rootFolderAddCheck({ exists: true, writable: true })).toBe("ok");
  });

  it("builds the request only for a known domain and a path, filling a blank label", () => {
    expect(ROOT_FOLDER_DOMAINS).toContain("periodical");
    expect(rootFolderCreateBody({ domain: "movie", path: " /data/movies ", label: "" })).toEqual({
      domain: "movie",
      path: "/data/movies",
      label: "movies",
    });
    expect(rootFolderCreateBody({ domain: "movie", path: "/data/movies", label: " Films " })).toMatchObject({ label: "Films" });
    expect(rootFolderCreateBody({ domain: "movie", path: "  ", label: "Films" })).toBeNull();
    expect(rootFolderCreateBody({ domain: "nonsense", path: "/x", label: "X" })).toBeNull();
  });
});
