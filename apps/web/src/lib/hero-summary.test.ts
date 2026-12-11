import { describe, expect, it } from "vitest";
import { heroFileSummary } from "./hero-summary.js";

const size = (bytes: number) => `${bytes} B`;

describe("hero file summary (FS025)", () => {
  it("keeps only the size for one edition with one file", () => {
    expect(heroFileSummary(1, 1, 2800, size)).toBe("2800 B");
  });
  it("counts editions and files only when there is more than one", () => {
    expect(heroFileSummary(2, 3, 10, size)).toBe("2 editions · 3 active files · 10 B");
    expect(heroFileSummary(1, 2, 10, size)).toBe("2 active files · 10 B");
  });
  it("says nothing when there is nothing to say", () => {
    expect(heroFileSummary(1, 0, 0, size)).toBeNull();
  });
});
