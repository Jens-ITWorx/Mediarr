import { describe, expect, it } from "vitest";
import { requireMassEditEvidence, requireSeasonPassApplyEvidence, requireSeasonPassReviewEvidence } from "./library-batch-evidence.js";

const change = { tags: { add: [3], remove: [] } };
const mass = () => ({ kind: "movie", dryRun: true, requested: 2, succeeded: 1, failed: 1, denied: 0,
  results: [{ id: "a", ok: true, revision: "a".repeat(64), tags: "changed" }, { id: "b", ok: false, code: "CONFLICT", message: "Changed" }] });
const reviewed = () => ({ version: 1, mode: "all", specials: "keep", items: [
  { seriesId: "a", ok: true, mode: "all", specials: "keep", toMonitor: 2, toUnmonitor: 1,
    unmonitoredWithFiles: 1, seasonChanges: [{ season: 1, monitored: true }], revision: "a".repeat(64), reviewToken: "signed" },
] });
const applied = () => ({ version: 1, mode: "all", specials: "keep", applied: 1, failed: 0, denied: 0,
  results: [{ seriesId: "a", ok: true, version: 1, mode: "all", specials: "keep", monitored: 2, unmonitored: 1, seasonsChanged: 1 }] });

describe("bulk edits require complete server evidence", () => {
  it("retains exact successes and explicit failures", () => {
    expect(requireMassEditEvidence(mass(), ["a", "b"], "movie", true, change)).toHaveLength(2);
  });
  it.each(["missing", "duplicate", "extra", "wrong-target", "wrong-totals", "wrong-mode", "missing-revision", "missing-outcome"])("refuses mass-edit %s evidence", kind => {
    const value = mass();
    if (kind === "missing") value.results.pop();
    if (kind === "duplicate") value.results[1] = value.results[0]!;
    if (kind === "extra") value.results.push(value.results[0]!);
    if (kind === "wrong-target") value.results[0]!.id = "unselected";
    if (kind === "wrong-totals") value.succeeded = 2;
    if (kind === "wrong-mode") value.dryRun = false;
    if (kind === "missing-revision") value.results[0]!.revision = "";
    if (kind === "missing-outcome") delete value.results[0]!.tags;
    expect(() => requireMassEditEvidence(value, ["a", "b"], "movie", true, change)).toThrow();
  });
  it("does not attribute an unrequested change to a valid request", () => {
    expect(() => requireMassEditEvidence(mass(), ["a", "b"], "movie", true, { seriesType: "anime" })).toThrow();
  });
  it("accepts a signed season review and exact apply results", () => {
    expect(requireSeasonPassReviewEvidence(reviewed(), ["a"], "all", "keep")).toHaveLength(1);
    expect(requireSeasonPassApplyEvidence(applied(), ["a"], "all", "keep")).toEqual({ applied: 1, failed: [] });
  });
  it.each(["missing-token", "negative-count", "files-exceed-changes", "duplicate-season", "wrong-settings"])("refuses season review %s", kind => {
    const value = reviewed();
    const item = value.items[0]!;
    if (kind === "missing-token") item.reviewToken = "";
    if (kind === "negative-count") item.toMonitor = -1;
    if (kind === "files-exceed-changes") item.unmonitoredWithFiles = 2;
    if (kind === "duplicate-season") item.seasonChanges.push(item.seasonChanges[0]!);
    if (kind === "wrong-settings") item.mode = "none";
    expect(() => requireSeasonPassReviewEvidence(value, ["a"], "all", "keep")).toThrow();
  });
  it.each(["wrong-totals", "missing-target", "wrong-settings", "malformed-count"])("refuses season apply %s", kind => {
    const value = applied();
    if (kind === "wrong-totals") value.applied = 0;
    if (kind === "missing-target") value.results = [];
    if (kind === "wrong-settings") value.results[0]!.mode = "none";
    if (kind === "malformed-count") value.results[0]!.monitored = Number.NaN;
    expect(() => requireSeasonPassApplyEvidence(value, ["a"], "all", "keep")).toThrow();
  });
});
