import { describe, expect, it } from "vitest";
import { alsoKnownAsLine, ownershipLabel, ownershipTone, ownershipTotals } from "./book-author-overview.js";

describe("OM036/OM038 author overview helpers", () => {
  it("labels and tones each ownership state distinctly", () => {
    const labels = new Set([ownershipLabel("present"), ownershipLabel("wanted"), ownershipLabel("none")]);
    expect(labels.size).toBe(3);
    expect(ownershipTone("present")).toBe("success");
    expect(ownershipTone("wanted")).toBe("wanted");
    expect(ownershipTone("none")).toBe("neutral");
  });
  it("totals works per format", () => {
    expect(
      ownershipTotals([
        { ebook: "present", audiobook: "present" },
        { ebook: "present", audiobook: "none" },
        { ebook: "wanted", audiobook: "none" },
      ])
    ).toEqual({ works: 3, ebook: 2, audiobook: 1, both: 1, neither: 1 });
  });
  it("names pseudonyms only when there are any", () => {
    expect(alsoKnownAsLine([])).toBeNull();
    expect(alsoKnownAsLine([{ name: "Robert Galbraith" }])).toContain("Robert Galbraith");
  });
});
