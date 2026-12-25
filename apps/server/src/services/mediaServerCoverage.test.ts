import { describe, expect, it } from "vitest";
import { mediaServerRootCoverage, suggestPathMappings } from "./mediaServerCoverage.js";

/** FE081 — proposed path mappings for roots no server library relates to (pure, never applied). */
describe("media server path mapping suggestions", () => {
  const library = (id: string, name: string, kind: string, paths: string[]) => ({ id, name, kind, paths });

  it("proposes the differing prefix when both sides end in the same folders", () => {
    const roots = [
      { path: "/mnt/user/ExampleMedia/Films", domain: "movie", label: null },
      { path: "/mnt/user/ExampleMedia/Series", domain: "series", label: null },
      { path: "/mnt/user/Other", domain: "music", label: null },
    ];
    const libraries = [
      library("1", "Films", "movie", ["/data/ExampleMedia/Films"]),
      library("2", "TV", "show", ["/data/ExampleMedia/Series"]),
    ];
    const report = mediaServerRootCoverage(roots, libraries, []);
    expect(report.noOverlap).toBe(true);
    expect(suggestPathMappings(report, libraries)).toEqual([
      {
        serverPath: "/data",
        mediarrPath: "/mnt/user",
        roots: ["/mnt/user/ExampleMedia/Films", "/mnt/user/ExampleMedia/Series"],
        sharedTail: "ExampleMedia/Films",
      },
    ]);
  });

  it("suggests nothing for covered roots or paths that are already identical", () => {
    const roots = [{ path: "/media/Films", domain: "movie", label: null }];
    const libraries = [library("1", "Films", "movie", ["/media/Films"])];
    const report = mediaServerRootCoverage(roots, libraries, []);
    expect(report.roots[0]!.state).toBe("covered");
    expect(suggestPathMappings(report, libraries)).toEqual([]);
  });
});
