import { describe, expect, it } from "vitest";
import { draftFromPolicy, parseBackupPolicyView, policyFromDraft } from "./backup-policy.js";

describe("ST104 backup schedule and retention setting", () => {
  it("reads the view and starts from the historic rule when nothing is stored", () => {
    const view = parseBackupPolicyView({ policy: null, legacyKeep: 14, schedule: { nextRunAt: null, enabled: true } })!;
    expect(draftFromPolicy(view)).toEqual({ time: "", keepDaily: "14", keepWeekly: "0" });
    const stored = parseBackupPolicyView({ policy: { time: "03:00", keepDaily: 14, keepWeekly: 8 }, legacyKeep: 14, schedule: null })!;
    expect(draftFromPolicy(stored)).toEqual({ time: "03:00", keepDaily: "14", keepWeekly: "8" });
    expect(parseBackupPolicyView({ policy: { time: "3am", keepDaily: 1, keepWeekly: 0 }, legacyKeep: 14, schedule: null })).toBeNull();
  });

  it("validates the draft before saving", () => {
    expect(policyFromDraft({ time: "03:00", keepDaily: "14", keepWeekly: "8" })).toEqual({ ok: true, policy: { time: "03:00", keepDaily: 14, keepWeekly: 8 } });
    expect(policyFromDraft({ time: "", keepDaily: "7", keepWeekly: "0" })).toEqual({ ok: true, policy: { time: null, keepDaily: 7, keepWeekly: 0 } });
    expect(policyFromDraft({ time: "25:00", keepDaily: "7", keepWeekly: "0" })).toEqual({ ok: false, problem: "time" });
    expect(policyFromDraft({ time: "", keepDaily: "0", keepWeekly: "0" })).toEqual({ ok: false, problem: "daily" });
    expect(policyFromDraft({ time: "", keepDaily: "3", keepWeekly: "-1" })).toEqual({ ok: false, problem: "weekly" });
  });
});
