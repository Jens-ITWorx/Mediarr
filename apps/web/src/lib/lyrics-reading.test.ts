import { describe, expect, it } from "vitest";
import { moveLyricsLine } from "./lyrics-reading.js";

describe("VI053 lyrics reading place", () => {
  it("moves within the lyrics and clears on Escape", () => {
    expect(moveLyricsLine(null, "ArrowDown", 3)).toBe(0);
    expect(moveLyricsLine(2, "ArrowDown", 3)).toBe(2);
    expect(moveLyricsLine(0, "ArrowUp", 3)).toBe(0);
    expect(moveLyricsLine(1, "End", 3)).toBe(2);
    expect(moveLyricsLine(1, "Escape", 3)).toBeNull();
    expect(moveLyricsLine(1, "x", 3)).toBe(1);
    expect(moveLyricsLine(null, "ArrowDown", 0)).toBeNull();
  });
});
