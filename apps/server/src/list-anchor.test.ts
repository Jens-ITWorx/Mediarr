import { describe, expect, it } from "vitest";
import { anchoredOffset, offsetAfterAnchor } from "./services/listAnchor.js";

describe("MA052 anchored paging", () => {
  const ordered = (ids: string[]) => async (start: number, count: number) => ids.slice(start, start + count);

  it("continues after the last card even when titles were added or left before it", async () => {
    // the browser holds a..c (offset 0, three cards); two imports landed before "c" since then
    const now = ["new1", "a", "new2", "b", "c", "d", "e"];
    expect(await anchoredOffset(3, "c", ordered(now))).toBe(5);
    // a title left the view before the anchor
    expect(await anchoredOffset(3, "c", ordered(["a", "c", "d"]))).toBe(2);
  });

  it("keeps the requested offset without an anchor, on the first page or when the card is gone", async () => {
    expect(await anchoredOffset(3, undefined, ordered(["a", "b", "c", "d"]))).toBe(3);
    expect(await anchoredOffset(0, "a", ordered(["a"]))).toBe(0);
    expect(await anchoredOffset(3, "gone", ordered(["a", "b", "c", "d"]))).toBe(3);
  });

  it("finds the anchor inside a bounded window", () => {
    expect(offsetAfterAnchor(["x", "y"], 10, "y")).toBe(12);
    expect(offsetAfterAnchor(["x"], 10, "z")).toBeNull();
  });
});
