import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { activeDownloadsPrefetch, missingWantedPrefetch, shouldIdlePrefetch } from "./idle-prefetch.js";

const page = (name: string) => readFileSync(new URL(`../pages/${name}`, import.meta.url), "utf8");

describe("idle prefetch after Start (MA037)", () => {
  const scope = ["user-1", false] as const;

  it("asks for the first page Downloads shows without filters", () => {
    expect(activeDownloadsPrefetch(scope)).toEqual({
      queryKey: ["downloads", "active", null, "user-1", false],
      url: "/downloads?state=active&limit=50",
    });
    // keep in step with the page itself
    const source = page("DownloadsPage.tsx");
    expect(source).toContain('queryKey: ["downloads", "active", activeCursor, ...scope]');
    expect(source).toContain("/downloads?state=active&limit=50");
  });

  it("asks for the first page Wanted shows without filters", () => {
    expect(missingWantedPrefetch(scope)).toEqual({
      queryKey: ["wanted", "missing", "", "", undefined, undefined, "user-1", false],
      url: "/wanted?state=missing&limit=50",
    });
    const source = page("WantedPage.tsx");
    expect(source).toContain('queryKey: ["wanted", state, domain, q, sort, cursor, ...scope]');
    expect(source).toContain('const state = filters.state ?? "missing";');
  });

  it("stays quiet on the data saver, hidden tabs and offline", () => {
    expect(shouldIdlePrefetch({ dataSaver: false, hidden: false, online: true })).toBe(true);
    expect(shouldIdlePrefetch({ dataSaver: true, hidden: false, online: true })).toBe(false);
    expect(shouldIdlePrefetch({ dataSaver: false, hidden: true, online: true })).toBe(false);
    expect(shouldIdlePrefetch({ dataSaver: false, hidden: false, online: false })).toBe(false);
  });
});
