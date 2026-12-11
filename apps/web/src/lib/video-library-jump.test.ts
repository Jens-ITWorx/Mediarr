import { describe, expect, it } from "vitest";
import {
  appendInitialVideoLibraryJumpHint, bindVideoLibraryJump, nextVideoLibraryJumpToken,
  parseVideoLibraryJump, readVideoLibraryJumpIndex, serializeVideoLibraryJump,
  videoLibraryJumpPointerSelection, videoLibraryJumpTokenAtPointer,
} from "./video-library-jump.js";

const index = (overrides: Record<string, unknown> = {}) => ({
  state: "ready", kind: "letter", sort: "title", order: "asc", total: 201,
  buckets: [{ token: "A", count: 101, firstOffset: 0, targetId: "opaque::A" }, { token: "B", count: 100, firstOffset: 101, targetId: "b/id?x" }], complete: true,
  ...overrides,
});

describe("video library position jumps", () => {
  it("rejects ambiguous duplicate or paired raw URL hints and normalizes ASCII letters", () => {
    expect(parseVideoLibraryJump(new URLSearchParams("jumpLetter=a"))).toEqual({ kind: "letter", token: "A" });
    expect(parseVideoLibraryJump(new URLSearchParams("jumpLetter=A&jumpLetter=B"))).toBeUndefined();
    expect(parseVideoLibraryJump({ jumpLetter: "A", jumpDecade: "1980" })).toBeUndefined();
    expect(parseVideoLibraryJump({ jumpLetter: "Ä" })).toBeUndefined();
    expect(parseVideoLibraryJump({ jumpLetter: "AB" })).toBeUndefined();
    expect(parseVideoLibraryJump({ jumpLetter: "" })).toBeUndefined();
    expect(parseVideoLibraryJump({ jumpLetter: "other" })).toEqual({ kind: "letter", token: "other" });
    expect(parseVideoLibraryJump({ jumpLetter: "unknown" })).toEqual({ kind: "letter", token: "unknown" });
    expect(parseVideoLibraryJump({ jumpDecade: "other" })).toEqual({ kind: "decade", token: "other" });
    expect(parseVideoLibraryJump({ jumpDecade: "unknown" })).toEqual({ kind: "decade", token: "unknown" });
  });

  it("keeps hints separate and strips them from every continuation, including cursor zero", () => {
    const selection = { kind: "letter" as const, token: "0-9" as const };
    expect(serializeVideoLibraryJump(selection).toString()).toBe("jumpLetter=0-9");
    expect(appendInitialVideoLibraryJumpHint(new URLSearchParams("q=full+selection"), selection, null).toString()).toBe("q=full+selection&jumpLetter=0-9");
    expect(appendInitialVideoLibraryJumpHint(new URLSearchParams("jumpLetter=A"), selection, 0).toString()).toBe("");
  });

  it("rejects truncated, duplicate, mismatched, and overflowing server indexes", () => {
    const expected = { sort: "title" as const, order: "asc" as const, filteredTotal: 201 };
    expect(readVideoLibraryJumpIndex(index(), expected)?.state).toBe("ready");
    expect(readVideoLibraryJumpIndex(index({ complete: false }), expected)).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index({ buckets: [{ token: "A", count: 101, firstOffset: 0, targetId: "x" }, { token: "A", count: 100, firstOffset: 101, targetId: "y" }] }), expected)).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index({ total: Number.MAX_SAFE_INTEGER + 1 }), expected)).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index(), { ...expected, sort: "year" })).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index({ buckets: [{ token: "A", count: 101, firstOffset: 0, targetId: "x" }, { token: "B", count: 100, firstOffset: 50, targetId: "y" }] }), expected)?.state).toBe("ready");
    expect(readVideoLibraryJumpIndex(index({ buckets: [{ token: "A", count: 101, firstOffset: 0, targetId: "x" }, { token: "B", count: 100, firstOffset: 0, targetId: "y" }] }), expected)).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index({ buckets: [{ token: "A", count: 100, firstOffset: 0, targetId: "x" }, { token: "B", count: 101, firstOffset: 150, targetId: "y" }] }), expected)).toBeUndefined();
    expect(readVideoLibraryJumpIndex(index({ kind: "decade", sort: "title" }), expected)).toBeUndefined();
  });

  it("positions only at the page containing the exact opaque target ID", () => {
    const parsed = readVideoLibraryJumpIndex(index(), { sort: "title", order: "asc", filteredTotal: 201 }, "letter");
    const selection = { kind: "letter" as const, token: "B" as const };
    const base = { selection, sort: "title" as const, order: "asc" as const, filteredTotal: 201, limit: 100, returnedIds: Array.from({ length: 100 }, (_, i) => i === 1 ? "b/id?x" : `row-${i}`) };
    expect(bindVideoLibraryJump(parsed, { ...base, returnedOffset: 100 }).offset).toBe(100);
    expect(bindVideoLibraryJump(parsed, { ...base, returnedOffset: 100, returnedIds: base.returnedIds.map(x => x === "b/id?x" ? "wrong" : x) }).state).toBe("unavailable");
    expect(bindVideoLibraryJump(parsed, { ...base, returnedOffset: 0 }).state).toBe("unavailable");
  });

  it("clamps horizontal or vertical rail coordinates and clears a canceled choice", () => {
    const tokens = ["A", "B", "C"];
    expect(videoLibraryJumpTokenAtPointer(-10, 10, 40, tokens)).toBe("A");
    expect(videoLibraryJumpTokenAtPointer(40, 10, 40, tokens)).toBe("C");
    expect(videoLibraryJumpTokenAtPointer(10, 10, 10, tokens)).toBeUndefined();
    expect(videoLibraryJumpTokenAtPointer(25, 10, 40, tokens)).toBe("B");
    expect(videoLibraryJumpPointerSelection("C", "cancel", "B")).toBeUndefined();
  });

  it("keeps keyboard movement bounded at first/last enabled bucket", () => {
    expect(nextVideoLibraryJumpToken(["A", "C", "Z"], "A", "ArrowLeft")).toBe("A");
    expect(nextVideoLibraryJumpToken(["A", "C", "Z"], "C", "PageDown")).toBe("Z");
    expect(nextVideoLibraryJumpToken(["A", "C", "Z"], "C", "ArrowUp")).toBe("A");
    expect(nextVideoLibraryJumpToken(["A", "C", "Z"], "C", "ArrowDown")).toBe("Z");
    expect(nextVideoLibraryJumpToken([], undefined, "Home")).toBeUndefined();
  });
});
