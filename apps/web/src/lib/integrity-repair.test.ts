import { describe, expect, it, vi } from "vitest";
import {
  planCanRun,
  planIsActive,
  planNeedsResume,
  planStatus,
  preconditionLines,
  stepStatus,
  boundedRepairPresentation,
} from "./integrity-repair.js";

describe("integrity repair plan client helpers", () => {
  it("explains exact Music track scope and held evidence without exposing a repair class identifier", () => {
    const presentation = boundedRepairPresentation("corruption.music-rendition-recycle");
    expect(presentation?.detail).toContain("preserving healthy tracks");
    expect(presentation?.held).toContain("current evidence or authority");
    expect(presentation?.detail).not.toContain("corruption.music-rendition-recycle");
    expect(preconditionLines({ canonicalIdentityPreserved: true }))
      .toEqual(["Canonical identity is preserved"]);
  });
  it("describes positive audio identification without displaying an implementation flag", () => {
    expect(preconditionLines({ verifiedAudio: true }))
      .toEqual(["Attachment is positively identified as audio"]);
  });
  it("labels every plan and step status with a tone", () => {
    for (const status of ["planned", "executing", "completed", "refused", "failed"] as const)
      expect(planStatus(status).label.length).toBeGreaterThan(0);
    for (const status of [
      "pending",
      "running",
      "done",
      "already_done",
      "refused",
      "failed",
    ] as const)
      expect(stepStatus(status).label.length).toBeGreaterThan(0);
    expect(stepStatus("already_done").tone).toBe("success");
    expect(planStatus("refused").tone).toBe("warning");
  });

  it("polls only executing plans and offers run/resume only while the plan can still run", () => {
    expect(planIsActive({ status: "executing" })).toBe(true);
    expect(planIsActive({ status: "completed" })).toBe(false);
    expect(planCanRun({ status: "planned" })).toBe(true);
    expect(planCanRun({ status: "failed" })).toBe(true);
    expect(planCanRun({ status: "refused" })).toBe(false);
    expect(planCanRun({ status: "completed" })).toBe(false);
    expect(planNeedsResume({ status: "failed", jobActive: false })).toBe(true);
    expect(planNeedsResume({ status: "executing", jobActive: false })).toBe(true);
    expect(planNeedsResume({ status: "executing", jobActive: true })).toBe(false);
    expect(planNeedsResume({ status: "completed", jobActive: false })).toBe(false);
  });

  it("renders preconditions as a checklist without the evidence hash", () => {
    expect(
      preconditionLines({
        revision: "a".repeat(64),
        freshFullDecodeCorruption: true,
        fileCount: 2,
      })
    ).toEqual(["fresh full decode corruption", "file count: 2"]);
  });
});

it.each(["en", "nl"])("presents bounded Audiobook repairs in %s while preserving metadata verbatim", async (locale) => {
  vi.resetModules();
  vi.stubGlobal("localStorage", { getItem: () => locale });
  try {
    const { loadUiCatalog } = await import("../i18n/messages.js");
    await loadUiCatalog();
    const { boundedRepairPresentation: presentation } = await import("./integrity-repair.js");
    const { applicationDisplayMessage } = await import("../i18n/application-message.js");
    const { successMessage } = await import("@mediarr/contracts/success-messages");
    const guidance = presentation("corruption.audiobook-part-recycle");
    expect(guidance?.detail).toContain(locale === "nl" ? "gezonde delen" : "healthy parts");
    expect(guidance?.held).toContain(locale === "nl" ? "bewijs" : "evidence");
    expect(guidance?.detail).not.toContain("corruption.audiobook-part-recycle");
    const work = "Owned $& {apiValue0}";
    const title = successMessage("successMessage.integrity.audiobookCorruption.title", { apiValue0: "2", apiValue1: work });
    expect(applicationDisplayMessage(title.message, title.displayMessage)).toBe(locale === "nl"
      ? `Beschadigd luisterboekdeel 2 van ${work} herstellen`
      : `Repair corrupt Audiobook part 2 for ${work}`);
    for (const [key, english, dutch] of [
      ["label", "Corrupt Audiobook part", "Beschadigd luisterboekdeel"],
      ["description", "healthy parts", "gezonde delen"],
      ["recycleStep", "verified corrupt", "geverifieerde beschadigde"],
      ["reopenStep", "matching recycle receipt", "bijbehorende prullenbakbewijs"],
    ] as const) {
      const message = successMessage(`successMessage.integrity.audiobookCorruption.${key}`);
      expect(applicationDisplayMessage(message.message, message.displayMessage)).toContain(locale === "nl" ? dutch : english);
    }
  } finally {
    vi.unstubAllGlobals();
    vi.resetModules();
  }
});
