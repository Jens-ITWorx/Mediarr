import { describe, expect, it } from "vitest";
import { readyAround } from "./eta.js";

describe("ready around (VI010)", () => {
  const now = new Date(2026, 10, 6, 21, 0);
  it("names today, tomorrow or a later day", () => {
    expect(readyAround(40 * 60, now)).toEqual({ kind: "today", at: new Date(2026, 10, 6, 21, 40) });
    expect(readyAround(3 * 3600 + 35 * 60, now)).toEqual({ kind: "tomorrow", at: new Date(2026, 10, 7, 0, 35) });
    expect(readyAround(3 * 86_400, now)?.kind).toBe("later");
  });
  it("says nothing without a usable ETA", () => {
    expect(readyAround(null, now)).toBeNull();
    expect(readyAround(-1, now)).toBeNull();
    expect(readyAround(365 * 86_400, now)).toBeNull();
  });
});
