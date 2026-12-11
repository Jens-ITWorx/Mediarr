import { describe, expect, it } from "vitest";
import { composeDocumentTitle, overallTransferPercent } from "./document-title.js";

describe("tab title with page name and count (MA108)", () => {
  it("names the page and puts a count in front", () => {
    expect(composeDocumentTitle("Downloads", 3)).toBe("(3) Downloads · Mediarr");
    expect(composeDocumentTitle("Downloads", 0)).toBe("Downloads · Mediarr");
  });

  it("falls back to the app name and collapses whitespace", () => {
    expect(composeDocumentTitle(null, 0)).toBe("Mediarr");
    expect(composeDocumentTitle("   ", 2)).toBe("(2) Mediarr");
    expect(composeDocumentTitle("Dune\n  (2021)", 0)).toBe("Dune (2021) · Mediarr");
    expect(composeDocumentTitle("Films", Number.NaN)).toBe("Films · Mediarr");
  });
});

describe("tab title with transfer progress (OP043)", () => {
  it("shows overall progress beside the count", () => {
    expect(composeDocumentTitle("Downloads", 3, 41.6)).toBe("(3 ↓ 42%) Downloads · Mediarr");
    expect(composeDocumentTitle("Downloads", 0, 50)).toBe("Downloads · Mediarr");
    expect(composeDocumentTitle("Downloads", 2, null)).toBe("(2) Downloads · Mediarr");
  });

  it("weighs progress by size when every moving transfer reports one", () => {
    expect(
      overallTransferPercent([
        { status: "downloading", progress: 0.5, transfer: { sizeBytes: 300 } },
        { status: "downloading", progress: 1, transfer: { sizeBytes: 100 } },
        { status: "completed", progress: 1, transfer: { sizeBytes: 900 } },
      ])
    ).toBeCloseTo(62.5);
    expect(
      overallTransferPercent([
        { status: "downloading", progress: 0.2 },
        { status: "downloading", progress: 0.6, transfer: { sizeBytes: 100 } },
      ])
    ).toBeCloseTo(40);
    expect(overallTransferPercent([{ status: "pending", progress: null }])).toBeNull();
  });
});
