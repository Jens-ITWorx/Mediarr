import { describe, expect, it } from "vitest";
import { isNewSince, newestSeen, readSeenMark, writeSeenMark } from "./notification-seen.js";

describe("notification seen mark (VI086)", () => {
  it("marks nothing new without a previous visit", () => {
    expect(isNewSince("2026-11-10T10:00:00Z", null)).toBe(false);
  });

  it("marks incidents after the mark as new", () => {
    const mark = Date.parse("2026-11-10T09:00:00Z");
    expect(isNewSince("2026-11-10T10:00:00Z", mark)).toBe(true);
    expect(isNewSince("2026-11-10T08:00:00Z", mark)).toBe(false);
    expect(isNewSince("not a date", mark)).toBe(false);
  });

  it("takes the newest readable time as the next mark", () => {
    expect(newestSeen(["2026-11-10T08:00:00Z", "bad", "2026-11-10T10:00:00Z"])).toBe(
      Date.parse("2026-11-10T10:00:00Z")
    );
    expect(newestSeen([])).toBeNull();
  });

  it("survives missing or throwing storage", () => {
    const throwing = {
      getItem: () => {
        throw new Error("blocked");
      },
      setItem: () => {
        throw new Error("blocked");
      },
    };
    expect(readSeenMark(undefined)).toBeNull();
    expect(readSeenMark(throwing)).toBeNull();
    expect(() => writeSeenMark(throwing, 5)).not.toThrow();
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    writeSeenMark(storage, 1234);
    expect(readSeenMark(storage)).toBe(1234);
  });
});
