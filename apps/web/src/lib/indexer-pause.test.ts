import { describe, expect, it } from "vitest";
import { indexerPausePhase } from "./indexer-pause.js";

const now = new Date("2026-11-10T12:00:00Z");
const base = {
  streak: 4,
  pausedUntil: null,
  lastFailureAt: "2026-11-10T11:50:00Z",
  lastRetestAt: null,
  lastRetestOk: null,
  retestDueAt: "2026-11-10T11:55:00Z",
};

describe("indexerPausePhase", () => {
  it("is nothing without a pause", () => {
    expect(indexerPausePhase(null, now)).toBeNull();
  });
  it("reports the pause window while it runs", () => {
    expect(indexerPausePhase({ ...base, pausedUntil: "2026-11-10T12:05:00Z" }, now)).toEqual({
      phase: "paused",
      until: "2026-11-10T12:05:00Z",
      streak: 4,
    });
  });
  it("waits for the retest once the window ended", () => {
    expect(indexerPausePhase(base, now)?.phase).toBe("retest-pending");
  });
  it("tells a failed retest with the next attempt", () => {
    expect(
      indexerPausePhase({ ...base, lastRetestAt: "2026-11-10T11:56:00Z", lastRetestOk: false, retestDueAt: "2026-11-10T12:11:00Z" }, now)
    ).toEqual({ phase: "retest-failed", at: "2026-11-10T11:56:00Z", dueAt: "2026-11-10T12:11:00Z", streak: 4 });
  });
  it("tells a passing retest", () => {
    expect(indexerPausePhase({ ...base, lastRetestAt: "2026-11-10T11:56:00Z", lastRetestOk: true, retestDueAt: null }, now)?.phase).toBe(
      "retest-passed"
    );
  });
});
