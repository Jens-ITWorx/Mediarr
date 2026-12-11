import { describe, expect, it } from "vitest";
import { importListOutcomeText } from "./import-list-outcome.js";

describe("ST061 import list outcome", () => {
  it("summarises the last recorded run", () => {
    const text = importListOutcomeText({ at: "2026-11-09T10:00:00.000Z", added: 3, existing: 40, skipped: 2 });
    expect(text).toMatch(/3/);
    expect(text).toMatch(/40/);
    expect(text).toMatch(/2/);
  });

  it("shows nothing without a trustworthy outcome", () => {
    expect(importListOutcomeText(undefined)).toBeNull();
    expect(importListOutcomeText(null)).toBeNull();
    expect(importListOutcomeText({ at: "nope", added: 1, existing: 1, skipped: 1 })).toBeNull();
    expect(importListOutcomeText({ at: "2026-11-09T10:00:00.000Z", added: -1, existing: 1, skipped: 1 })).toBeNull();
    expect(importListOutcomeText({ at: "2026-11-09T10:00:00.000Z", added: 1.5, existing: 1, skipped: 1 })).toBeNull();
  });
});
