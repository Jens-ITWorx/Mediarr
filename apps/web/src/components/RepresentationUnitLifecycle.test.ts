import { describe, expect, it } from "vitest";
import { unitTiming, type RetentionUnitView } from "./RepresentationUnitLifecycle.js";

const unit = (patch: Partial<RetentionUnitView>): RetentionUnitView => ({
  domain: "audiobook-edition",
  unitId: "u",
  parentId: "p",
  itemLabel: "Book · audiobook",
  slotKey: null,
  slotLabel: null,
  fileCount: 3,
  totalBytes: 30,
  retention: {
    mode: "managed",
    minimumAgeDays: 7,
    gracePeriodDays: 14,
    requireWatched: false,
    requireStoragePressure: false,
  },
  state: "actionable",
  actionable: true,
  eligibleSince: "2026-01-01T00:00:00.000Z",
  graceUntil: "2026-01-15T00:00:00.000Z",
  hold: null,
  reason: null,
  retirement: "reviewed_deletion",
  revision: "a".repeat(64),
  ...patch,
});

describe("unit lifecycle timing", () => {
  it("summarises keep, grace, hold and actionable states", () => {
    expect(unitTiming(unit({ retention: null }))).toBe("Policy source changed");
    expect(
      unitTiming(unit({ retention: { ...unit({}).retention!, mode: "keep" }, state: "keep" }))
    ).toBe("Retention: keep");
    expect(unitTiming(unit({ state: "grace", actionable: false }))).toMatch(
      /^Minimum age 7d · grace 14d · grace until /
    );
    expect(
      unitTiming(unit({ state: "protected", actionable: false, hold: { mode: "protect", until: null, reason: null } }))
    ).toBe("Minimum age 7d · grace 14d · protected until cleared");
    expect(
      unitTiming(
        unit({
          state: "postponed",
          actionable: false,
          hold: { mode: "postpone", until: "2026-02-01T00:00:00.000Z", reason: null },
        })
      )
    ).toMatch(/postponed until /);
    expect(unitTiming(unit({}))).toMatch(/actionable since /);
    expect(unitTiming(unit({ state: "aging", actionable: false }))).toMatch(/eligible from /);
  });
});
