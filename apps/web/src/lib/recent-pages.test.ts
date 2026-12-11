import { describe, expect, it } from "vitest";
import { isRecentDetailPath, parseRecentPages, recentPagesKey, rememberPage } from "./recent-pages.js";

describe("continue where you were (SN011)", () => {
  it("remembers title pages only", () => {
    expect(isRecentDetailPath("/movie/abc")).toBe(true);
    expect(isRecentDetailPath("/series/12")).toBe(true);
    expect(isRecentDetailPath("/music/artists/x")).toBe(true);
    expect(isRecentDetailPath("/movies")).toBe(false);
    expect(isRecentDetailPath("/settings/profiles")).toBe(false);
    expect(isRecentDetailPath("/adult/items/1")).toBe(false);
    expect(isRecentDetailPath("/movie/abc/extra")).toBe(false);
  });

  it("keeps five, newest first, one per page", () => {
    let list = rememberPage([], { path: "/movie/1", title: "Dune", at: 1 });
    for (let i = 2; i <= 6; i++) list = rememberPage(list, { path: `/movie/${i}`, title: `T${i}`, at: i });
    expect(list.map((item) => item.path)).toEqual(["/movie/6", "/movie/5", "/movie/4", "/movie/3", "/movie/2"]);
    list = rememberPage(list, { path: "/movie/4", title: "Again", at: 9 });
    expect(list[0]).toEqual({ path: "/movie/4", title: "Again", at: 9 });
    expect(list).toHaveLength(5);
    expect(rememberPage(list, { path: "/movie/7", title: "  ", at: 10 })).toEqual(list);
  });

  it("reads a stored list defensively, per account", () => {
    expect(parseRecentPages([{ path: "/movie/1", title: "A", at: 1 }, { path: "/adult/1", title: "B", at: 2 }, "x", null])).toEqual([
      { path: "/movie/1", title: "A", at: 1 },
    ]);
    expect(parseRecentPages({})).toEqual([]);
    expect(recentPagesKey("u1")).not.toBe(recentPagesKey("u2"));
  });
});
