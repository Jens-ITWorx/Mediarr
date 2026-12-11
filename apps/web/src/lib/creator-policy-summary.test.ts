import { describe, expect, it } from "vitest";
import { creatorPolicySummary } from "./creator-policy-summary.js";

describe("creator policy summary", () => {
  it("says the effective policy in one sentence", () => {
    expect(
      creatorPolicySummary({
        futureMode: "auto",
        initialHistory: { kind: "since", sinceDate: "2024-01-01" },
        contentKinds: { short: "ignore" },
        upgrades: "on",
        retention: { keepLatest: 20, maxAgeDays: null },
      })
    ).toMatch(/^New uploads automatically, everything since .*2024, shorts excluded, upgrades on, keeps the newest 20$/);
  });

  it("covers filters, only-kinds and the quiet defaults", () => {
    expect(
      creatorPolicySummary({
        futureMode: "discover",
        initialHistory: { kind: "future-only" },
        filter: { minDurationSeconds: 600, contentKinds: ["video"] },
      })
    ).toBe("New uploads are only discovered, no earlier uploads, at least 10 min, shorts excluded, livestreams excluded");
  });
});
