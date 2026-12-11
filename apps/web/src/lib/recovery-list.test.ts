import { describe, expect, it } from "vitest";
import { arrangeProblems, isNewSince, nextAttemptText, problemTypeCounts, quarantineAge, strikeText, type ProblemLike } from "./recovery-list.js";
import { formatRelative } from "./format.js";

const problem = (over: Partial<ProblemLike> & { fingerprint: string }): ProblemLike => ({
  problemType: "TRANSIENT_FAILURE",
  strikes: 1,
  strikeLimit: 3,
  blocked: false,
  firstSeenAt: "2026-11-01T10:00:00.000Z",
  lastSeenAt: "2026-11-01T10:00:00.000Z",
  quarantine: [],
  rehunt: null,
  ...over,
});

describe("download problem list", () => {
  const lastVisit = Date.parse("2026-11-05T00:00:00.000Z");
  const rows = [
    problem({ fingerprint: "old-recent", lastSeenAt: "2026-11-04T10:00:00.000Z" }),
    problem({ fingerprint: "old-older", lastSeenAt: "2026-11-02T10:00:00.000Z", blocked: true, problemType: "CORRUPT_ARCHIVE" }),
    problem({ fingerprint: "new", firstSeenAt: "2026-11-05T10:00:00.000Z", lastSeenAt: "2026-11-05T10:00:00.000Z", quarantine: [{}] }),
  ];

  it("OP079 + OP076: new problems first, then the latest failure", () => {
    expect(arrangeProblems(rows, { kind: "all" }, lastVisit).map((p) => p.fingerprint)).toEqual(["new", "old-recent", "old-older"]);
    expect(arrangeProblems(rows, { kind: "all" }, null).map((p) => p.fingerprint)).toEqual(["new", "old-recent", "old-older"]);
    expect(isNewSince(rows[2]!, lastVisit)).toBe(true);
    expect(isNewSince(rows[2]!, null)).toBe(false);
  });

  it("OP076 + OP077: filters by type, blocked and quarantined", () => {
    expect(arrangeProblems(rows, { kind: "type", type: "CORRUPT_ARCHIVE" }, null).map((p) => p.fingerprint)).toEqual(["old-older"]);
    expect(arrangeProblems(rows, { kind: "blocked" }, null).map((p) => p.fingerprint)).toEqual(["old-older"]);
    expect(arrangeProblems(rows, { kind: "quarantined" }, null).map((p) => p.fingerprint)).toEqual(["new"]);
    expect(problemTypeCounts(rows)).toEqual([
      { type: "TRANSIENT_FAILURE", count: 2 },
      { type: "CORRUPT_ARCHIVE", count: 1 },
    ]);
  });

  it("OP073: shows the strike threshold until the release is blocked", () => {
    expect(strikeText({ strikes: 2, strikeLimit: 3, blocked: false })).toBe("2 of 3 strikes: at 3 this release is blocked automatically");
    expect(strikeText({ strikes: 3, strikeLimit: 3, blocked: true })).toBe("3 strikes");
    expect(strikeText({ strikes: 1, blocked: false })).toBe("1 strike");
  });

  it("OP074: names the next automatic attempt", () => {
    const now = Date.parse("2026-11-06T10:00:00.000Z");
    const at = "2026-11-06T12:00:00.000Z";
    expect(nextAttemptText({ attempts: 1, nextAttemptAt: at, exhausted: false }, now)).toBe(`next attempt ${formatRelative(at, now)}`);
    expect(nextAttemptText({ attempts: 5, nextAttemptAt: at, exhausted: true }, now)).toBeNull();
    expect(nextAttemptText(null, now)).toBeNull();
  });
});

describe("quarantine age (OP086)", () => {
  const now = Date.parse("2026-11-06T12:00:00.000Z");
  it("counts whole days and flags anything past thirty", () => {
    expect(quarantineAge("2026-11-06T08:00:00.000Z", now)).toMatchObject({ days: 0, old: false });
    expect(quarantineAge("2026-10-25T12:00:00.000Z", now)).toMatchObject({ days: 12, old: false });
    const old = quarantineAge("2026-10-01T12:00:00.000Z", now)!;
    expect(old).toMatchObject({ days: 36, old: true });
    expect(old.text).toContain(" · ");
    expect(quarantineAge("not a date", now)).toBeNull();
  });
});
