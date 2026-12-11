import { describe, expect, it } from "vitest";
import { describeRetentionPreview, keepRecentDraft, keepRecentImpact } from "./PodcastRetention.js";

const preview = (overrides: Partial<Parameters<typeof describeRetentionPreview>[0]>) => ({
  rules: { keepRecent: null, maxAgeDays: 30, listenedOnly: false },
  downloaded: 10,
  favoritesProtected: 0,
  candidates: [],
  candidateCount: 0,
  ...overrides,
});

describe("podcast retention preview copy", () => {
  it("states when no rule is set, nothing goes, or what goes", () => {
    expect(
      describeRetentionPreview(
        preview({ rules: { keepRecent: null, maxAgeDays: null, listenedOnly: false } })
      )
    ).toBe("No retention rule is set; downloaded episodes are kept.");
    expect(describeRetentionPreview(preview({ favoritesProtected: 2 }))).toBe(
      "No downloaded episode would be removed. 2 favorite(s) are always kept."
    );
    expect(describeRetentionPreview(preview({ candidateCount: 3 }))).toMatch(
      /^3 of 10 downloaded episode\(s\) would be moved to the recycle bin/
    );
  });
});

describe("keep-recent draft impact (OM077)", () => {
  it("reads a draft value as the preview wants it", () => {
    expect(keepRecentDraft(null)).toBeNull();
    expect(keepRecentDraft("  ")).toBe("none");
    expect(keepRecentDraft("10")).toBe(10);
    expect(keepRecentDraft("0")).toBeNull();
    expect(keepRecentDraft("1e3")).toBeNull();
  });
  it("names what disappears and how much space that is", () => {
    expect(keepRecentImpact({ candidateCount: 34, candidateBytes: 2_100_000_000 }, 10)).toMatch(
      /^Keeping 10 removes 34 episode\(s\) \(2[.,]1 GB\)/
    );
    expect(keepRecentImpact({ candidateCount: 3, candidateBytes: null }, 10)).toBe(
      "Keeping 10 removes 3 episode(s)."
    );
    expect(keepRecentImpact({ candidateCount: 0 }, 10)).toBe("Keeping 10 removes nothing.");
    expect(keepRecentImpact({ candidateCount: 0 }, "none")).toBe("Without a limit nothing is removed by this rule.");
  });
});
