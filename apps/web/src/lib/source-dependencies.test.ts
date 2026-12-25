import { describe, expect, it } from "vitest";
import { dependencyLines, parseSourceDependencies } from "./source-dependencies.js";

describe("source dependencies (ST005)", () => {
  it("names live grabs, being the last of its kind and recent use; unknown is never 'nothing'", () => {
    const deps = parseSourceDependencies({ enabled: true, liveGrabs: 2, recentGrabs: 9, lastOfItsKind: true });
    const lines = dependencyLines(deps, "client");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toContain("2");
    expect(dependencyLines({ enabled: false, liveGrabs: 0, recentGrabs: 0, lastOfItsKind: true }, "indexer")).toHaveLength(1);
    expect(dependencyLines(null, "indexer")[0]).not.toBe(dependencyLines({ enabled: true, liveGrabs: 0, recentGrabs: 0, lastOfItsKind: false }, "indexer")[0]);
    const uncertain = dependencyLines({ enabled: true, liveGrabs: 0, recentGrabs: 0, lastOfItsKind: null }, "indexer");
    expect(uncertain).toHaveLength(1);
    expect(uncertain[0]).toContain("could not verify");
    expect(() => parseSourceDependencies({ enabled: true, liveGrabs: -1, recentGrabs: 0, lastOfItsKind: null })).toThrow();
  });
});
