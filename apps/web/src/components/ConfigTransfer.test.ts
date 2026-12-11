import { describe, expect, it } from "vitest";
import { canApplyPreview } from "./ConfigTransfer.js";

const preview = (counts: Partial<Record<string, number>>) =>
  ({
    version: 1,
    items: [],
    counts: { create: 0, update: 0, unchanged: 0, keep_existing: 0, conflict: 0, ...counts },
    unresolvedSecrets: [],
    unsupported: [],
    digest: "d".repeat(64),
  }) as Parameters<typeof canApplyPreview>[0];

describe("config import gating", () => {
  it("applies only a conflict-free preview that changes something", () => {
    expect(canApplyPreview(undefined)).toBe(false);
    expect(canApplyPreview(preview({ unchanged: 3 }))).toBe(false);
    expect(canApplyPreview(preview({ create: 1 }))).toBe(true);
    expect(canApplyPreview(preview({ update: 1, conflict: 1 }))).toBe(false);
  });
});
