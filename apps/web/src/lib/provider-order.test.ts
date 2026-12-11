import { describe, expect, it } from "vitest";
import { activeProvider, moveProvider, parseProviderOrderView } from "./provider-order.js";

describe("ST067 provider fallback order", () => {
  it("reads the server view and refuses a malformed one", () => {
    expect(parseProviderOrderView({ domains: [{ domain: "series", chain: ["tmdb", "tvdb"], order: ["tvdb", "tmdb"], custom: true }] })).toEqual([
      { domain: "series", chain: ["tmdb", "tvdb"], order: ["tvdb", "tmdb"], custom: true },
    ]);
    expect(parseProviderOrderView({ domains: [{ domain: "series", chain: "tmdb" }] })).toBeNull();
  });

  it("moves entries within bounds", () => {
    expect(moveProvider(["a", "b", "c"], 2, -1)).toEqual(["a", "c", "b"]);
    expect(moveProvider(["a", "b"], 0, -1)).toEqual(["a", "b"]);
    expect(moveProvider(["a", "b"], 1, 1)).toEqual(["a", "b"]);
  });

  it("marks the first provider that can answer", () => {
    const providers = [
      { key: "tmdb", enabled: true, health: { breakerOpen: true } },
      { key: "tvdb", enabled: true, health: null },
    ];
    expect(activeProvider(["tmdb", "tvdb"], providers)).toBe("tvdb");
    expect(activeProvider(["tmdb"], providers)).toBeNull();
    expect(activeProvider(["unknown"], providers)).toBeNull();
  });
});
