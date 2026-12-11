import { afterEach, describe, expect, it, vi } from "vitest";
import { readSavedViews, withSavedView, writeSavedViews } from "./saved-views.js";

describe("saved library views", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("replaces a view by name case-insensitively, newest first, and ignores blank names", () => {
    const views = withSavedView([{ name: "4K", search: "?q=a" }], {
      name: "Missing",
      search: "?filter=missing",
    });
    expect(withSavedView(views, { name: "4k", search: "?q=b" })).toEqual([
      { name: "4k", search: "?q=b" },
      { name: "Missing", search: "?filter=missing" },
    ]);
    expect(withSavedView(views, { name: "  ", search: "" })).toBe(views);
  });

  it("round-trips per page and drops malformed stored entries", () => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => store.set(key, value),
    });
    writeSavedViews("/movies", [{ name: "A", search: "?x=1" }]);
    expect(readSavedViews("/movies")).toEqual([{ name: "A", search: "?x=1" }]);
    expect(readSavedViews("/series")).toEqual([]);
    store.set("mediarr.views./movies", JSON.stringify([{ name: "B", search: "javascript:1" }, 3]));
    expect(readSavedViews("/movies")).toEqual([]);
  });
});
