import { describe, expect, it } from "vitest";
import { parseDuplicateGrabs, shouldCheckDuplicates } from "./duplicate-grabs.js";

const grab = (id: string) => ({ id, releaseTitle: `${id}.mkv`, status: "downloading", grabbedAt: "2026-11-10T00:00:00.000Z", downloadClientId: null, indexerId: null });

describe("duplicate grabs (OP036)", () => {
  it("reads groups of two or more and refuses anything else", () => {
    expect(parseDuplicateGrabs({ groups: [{ resourceRef: "movie:1", slotKey: null, grabs: [grab("a"), grab("b")] }], truncated: false }).groups).toHaveLength(1);
    expect(() => parseDuplicateGrabs({ groups: [{ resourceRef: "movie:1", slotKey: null, grabs: [grab("a")] }], truncated: false })).toThrow();
    expect(() => parseDuplicateGrabs({ groups: [] })).toThrow();
  });
  it("asks only when two or more transfers are active", () => {
    expect(shouldCheckDuplicates(0)).toBe(false);
    expect(shouldCheckDuplicates(1)).toBe(false);
    expect(shouldCheckDuplicates(2)).toBe(true);
  });
});
