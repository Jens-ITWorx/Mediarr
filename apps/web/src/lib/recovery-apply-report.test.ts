import { describe, expect, it } from "vitest";
import { episodeLabel, recoveryApplyReport } from "./recovery-apply-report.js";
import { t } from "../i18n/messages.js";

describe("recoveryApplyReport (OP116)", () => {
  const items = [episodeLabel({ seasonNumber: 1, episodeNumber: 1, title: "Pilot" }), episodeLabel({ seasonNumber: 1, episodeNumber: 2, title: "" })];

  it("labels episodes compactly", () => {
    expect(items).toEqual(["S01E01 · Pilot", "S01E02"]);
  });

  it("counts every item of a successful apply as restored", () => {
    const report = recoveryApplyReport({ kind: "pack", title: "Show (2020)", items, outcome: { status: "reconstructed" } });
    expect(report.applied).toBe(2);
    expect(report.summary).toBe(`${t("recoveryReport.applied", { count: 2 })} · ${t("recoveryReport.skipped", { count: 0 })}`);
    expect(report.rows.every((row) => row.result === "applied" && row.reason === null)).toBe(true);
    expect(report.nothingChanged).toBe(false);
  });

  it("skips with a reason when the exact result was already there", () => {
    const report = recoveryApplyReport({ kind: "movie", title: "Dune (2021)", items: [], outcome: { status: "already-reconstructed" } });
    expect(report.rows).toEqual([{ label: "Dune (2021)", result: "skipped", reason: t("recoveryReport.alreadyReconstructed") }]);
    expect(report.nothingChanged).toBe(true);
    const bound = recoveryApplyReport({ kind: "bind", title: "a.mkv", items: [], outcome: { status: "already-bound" } });
    expect(bound.rows[0]?.reason).toBe(t("recoveryReport.alreadyBound"));
  });

  it("marks every item failed with the server's reason (one transaction: nothing partly applied)", () => {
    const report = recoveryApplyReport({ kind: "pack", title: "Show", items, outcome: { error: "Preview expired" } });
    expect(report.failed).toBe(2);
    expect(report.rows.map((row) => row.reason)).toEqual(["Preview expired", "Preview expired"]);
    expect(report.summary).toContain(t("recoveryReport.failed", { count: 2 }));
    expect(report.nothingChanged).toBe(true);
    expect(recoveryApplyReport({ kind: "movie", title: "X", items: [], outcome: { error: " " } }).rows[0]?.reason).toBe(t("recoveryReport.failedUnknown"));
  });
});
