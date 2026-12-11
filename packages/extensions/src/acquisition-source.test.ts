import { describe, expect, it } from "vitest";
import { sourcesFor, type AcquisitionSource } from "./acquisition-source.js";

/** Master TODO 198 — one typed seam over every way media is obtained. */
describe("sourcesFor", () => {
  it("lists the sources able to acquire a resource and contains a failing availability check", async () => {
    const sources: AcquisitionSource[] = [
      {
        key: "indexers",
        kind: "indexed-release",
        displayName: "Indexers",
        resourceKinds: ["movie", "album"],
        available: async () => ({ available: true, reason: null }),
      },
      {
        key: "peer",
        kind: "peer-search",
        displayName: "Peers",
        resourceKinds: ["album"],
        available: async () => {
          throw new Error("unreachable");
        },
      },
    ];
    expect(await sourcesFor(sources, "movie:1")).toEqual([
      {
        key: "indexers",
        kind: "indexed-release",
        displayName: "Indexers",
        available: true,
        reason: null,
      },
    ]);
    expect(
      (await sourcesFor(sources, "album:1")).map((s) => [s.key, s.available, s.reason])
    ).toEqual([
      ["indexers", true, null],
      ["peer", false, "unreachable"],
    ]);
    expect(await sourcesFor(sources, "game:1")).toEqual([]);
  });
});
