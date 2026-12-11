import { describe, expect, it } from "vitest";
import { cacheFreshPercent } from "./provider-cache.js";

describe("provider cache ratio (ST070)", () => {
  it("rounds the fresh share and clamps odd numbers", () => {
    expect(cacheFreshPercent({ entries: 3, fresh: 2 })).toBe(67);
    expect(cacheFreshPercent({ entries: 4, fresh: 9 })).toBe(100);
    expect(cacheFreshPercent({ entries: 4, fresh: -1 })).toBe(0);
  });
  it("is unknown for an empty cache", () => {
    expect(cacheFreshPercent({ entries: 0, fresh: 0 })).toBeNull();
  });
});
