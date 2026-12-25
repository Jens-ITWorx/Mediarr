import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { RecoveryService, classifyFailure, isStorageProblem, releaseFingerprint, REHUNT_MAX_ATTEMPTS, strikeLimit } from "./recovery.js";

/**
 * Download Recovery (§28). The properties that matter: failures are classified from evidence, strikes
 * accrue against the EXACT release (never a group or indexer), and a deterministic failure is never
 * retried against the same bytes.
 */

let ctx: TestDbContext;
const svc = () => new RecoveryService(ctx.handle.db);

beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

describe("failure classification", () => {
  it("tells a storage problem from a problem with the release", () => {
    for (const reason of ["EACCES: permission denied, link '/a' -> '/b'", "EROFS: read-only file system, open '/b'",
      "ENOSPC: no space left on device, write", "insufficient free space", "ENOTCONN: socket is not connected, stat '/mnt/user'"])
      expect(isStorageProblem(reason), reason).toBe(true);
    for (const reason of ["copy verification failed", "no media files found", "archive unpack corrupt: CRC mismatch", null])
      expect(isStorageProblem(reason), String(reason)).toBe(false);
  });

  it("classifies the operational failure modes from their reasons", () => {
    expect(classifyFailure("download stalled — no peers").category).toBe("stalled");
    expect(classifyFailure("tracker returned unregistered torrent").category).toBe("tracker-error");
    expect(classifyFailure("archive unpack corrupt: CRC mismatch").category).toBe("corrupt-archive");
    for (const reason of [
      "unpack_extractor_unavailable: 7z not found",
      "unpack_insufficient_staging_space: 2 GB short",
      "unpack_extraction_failed: interrupted",
    ]) {
      expect(classifyFailure(reason).category).toBe("reconciliation-required");
      expect(classifyFailure(reason).deterministic).toBe(false);
    }
    expect(classifyFailure("unpack_corrupt: bad header").category).toBe("corrupt-archive");
    expect(classifyFailure("ffprobe found no video stream").category).toBe("invalid-media");
    expect(classifyFailure("import needs_review").category).toBe("reconciliation-required");
    expect(classifyFailure("unsafe_archive traversal entry").category).toBe("unsafe-payload");
    expect(classifyFailure(null).category).toBe("unknown");
  });

  it("marks byte-level failures deterministic and transport failures not", () => {
    expect(classifyFailure("corrupt archive").deterministic).toBe(true);
    expect(classifyFailure("invalid media").deterministic).toBe(true);
    expect(classifyFailure("stalled").deterministic).toBe(false);
    expect(classifyFailure("tracker error").deterministic).toBe(false);
  });

  it("checks safety-relevant patterns before the generic import wrapper", () => {
    // a generic "import failed" prefix must not mask an unsafe payload
    expect(classifyFailure("import failed: unsafe_archive entry escapes root").category).toBe(
      "unsafe-payload"
    );
  });
});

describe("strike limits (OP073)", () => {
  it("names the block threshold per category, falling back to unknown", () => {
    expect(strikeLimit("stalled")).toBe(3);
    expect(strikeLimit("import-failed")).toBe(2);
    expect(strikeLimit("corrupt-archive")).toBe(1);
    expect(strikeLimit("not-a-category")).toBe(3);
    expect(strikeLimit(null)).toBe(3);
  });
});

describe("strikes are recorded against the EXACT release", () => {
  it("distinguishes the same title from different indexers", () => {
    expect(releaseFingerprint("Movie.2024.1080p", "indexer-a")).not.toBe(
      releaseFingerprint("Movie.2024.1080p", "indexer-b")
    );
  });

  it("is stable and case-insensitive for the same release", () => {
    expect(releaseFingerprint("Movie.2024.1080p", "a")).toBe(
      releaseFingerprint("  movie.2024.1080P ", "a")
    );
  });

  it("accumulates strikes and retries a transient failure until the limit", async () => {
    const input = {
      releaseTitle: "Movie.2024.1080p",
      indexerId: "a",
      resourceRef: "movie:m1",
      reason: "download stalled",
    };
    const first = await svc().recordFailure(input);
    expect(first.action).toBe("retry");
    expect(first.strikes).toBe(1);
    expect(first.blocked).toBe(false);
    expect(first.why).toMatch(/strike 1 of 3/);

    await svc().recordFailure(input);
    const third = await svc().recordFailure(input);
    expect(third.strikes).toBe(3);
    expect(third.blocked).toBe(true);
    // blocked → find a DIFFERENT release, not a broader ban
    expect(third.action).toBe("re-hunt");
  });

  it("blocks a deterministic failure on the FIRST occurrence — re-downloading identical bytes is pointless", async () => {
    const decision = await svc().recordFailure({
      releaseTitle: "Bad.Encode.2024",
      indexerId: "a",
      resourceRef: "movie:m2",
      reason: "archive unpack corrupt: CRC mismatch",
    });
    expect(decision.strikes).toBe(1);
    expect(decision.blocked).toBe(true);
    expect(decision.action).toBe("re-hunt");
    expect(decision.why).toMatch(/deterministic/);
  });

  it("quarantines an unsafe payload rather than retrying it", async () => {
    const decision = await svc().recordFailure({
      releaseTitle: "Sketchy.2024",
      indexerId: "a",
      resourceRef: "movie:m3",
      reason: "denied payload: executable in archive",
    });
    expect(decision.action).toBe("quarantine");
    expect(decision.blocked).toBe(true);
  });

  it("routes a reconciliation-required failure to the operator, never to an automatic retry", async () => {
    const decision = await svc().recordFailure({
      releaseTitle: "Needs.Review.2024",
      indexerId: "a",
      resourceRef: "movie:m4",
      reason: "import needs_review",
    });
    expect(decision.action).toBe("operator-review");
  });

  it("blocking one release NEVER blocks another release from the same group/indexer", async () => {
    await svc().recordFailure({
      releaseTitle: "Group.Release.One.2024",
      indexerId: "a",
      resourceRef: "movie:m5",
      reason: "corrupt archive",
    });
    expect(await svc().isBlocked("Group.Release.One.2024", "a")).toBe(true);
    // a different release from the same indexer is untouched — no collateral ban
    expect(await svc().isBlocked("Group.Release.Two.2024", "a")).toBe(false);

    const blocked = await svc().blockedFingerprints("movie:m5");
    expect(blocked.size).toBe(1);
  });

  it("lets an operator forgive a release so it becomes eligible again", async () => {
    await svc().recordFailure({
      releaseTitle: "Forgiven.2024",
      indexerId: "a",
      resourceRef: "movie:m6",
      reason: "corrupt archive",
    });
    expect(await svc().isBlocked("Forgiven.2024", "a")).toBe(true);
    await svc().forgive(releaseFingerprint("Forgiven.2024", "a"));
    expect(await svc().isBlocked("Forgiven.2024", "a")).toBe(false);
  });

  it("lists strikes with the evidence behind them", async () => {
    await svc().recordFailure({
      releaseTitle: "Listed.2024",
      indexerId: "a",
      resourceRef: "movie:m7",
      reason: "download stalled",
    });
    const rows = await svc().list();
    const row = rows.find((r) => r.releaseTitle === "Listed.2024")!;
    expect(row.strikes).toBe(1);
    expect(row.category).toBe("stalled");
    expect(row.reason).toMatch(/stalled/);
  });
});

describe("bounded re-Hunt scheduling (§21)", () => {
  const input = {
    resourceRef: "movie:m-rehunt",
    reason: "archive unpack corrupt",
    category: "corrupt-archive" as const,
  };

  it("schedules with exponential backoff rather than retrying immediately", async () => {
    const first = await svc().scheduleRehunt(input);
    expect(first.scheduled).toBe(true);
    expect(first.attempts).toBe(1);
    expect(first.exhausted).toBe(false);
    // the next attempt is in the future — a failure never causes an immediate re-search
    expect(new Date(first.nextAttemptAt!).getTime()).toBeGreaterThan(Date.now());

    const second = await svc().scheduleRehunt(input);
    expect(second.attempts).toBe(2);
    // backoff grows, so a persistent problem stops hammering indexers
    expect(new Date(second.nextAttemptAt!).getTime()).toBeGreaterThan(
      new Date(first.nextAttemptAt!).getTime()
    );
  });

  it("STOPS after the attempt ceiling instead of looping forever", async () => {
    let last = await svc().scheduleRehunt(input);
    for (let i = 0; i < REHUNT_MAX_ATTEMPTS; i++) last = await svc().scheduleRehunt(input);
    expect(last.exhausted).toBe(true);
    expect(last.scheduled).toBe(false);
    expect(last.nextAttemptAt).toBeNull();

    // an exhausted item is never rescheduled again — that is the whole point of the ceiling
    const again = await svc().scheduleRehunt(input);
    expect(again.scheduled).toBe(false);
    expect(again.exhausted).toBe(true);
  });

  it("only returns re-Hunts whose backoff has actually elapsed", async () => {
    await svc().scheduleRehunt(input);
    expect(await svc().dueRehunts(new Date())).toEqual([]);
    const later = new Date(Date.now() + 60 * 60 * 1000);
    expect((await svc().dueRehunts(later)).map((r) => r.resourceRef)).toContain(input.resourceRef);
  });

  it("never returns an exhausted item as due", async () => {
    for (let i = 0; i <= REHUNT_MAX_ATTEMPTS; i++) await svc().scheduleRehunt(input);
    const later = new Date(Date.now() + 24 * 60 * 60 * 1000);
    expect(await svc().dueRehunts(later)).toEqual([]);
  });

  it("clears recovery state so a fixed item starts fresh", async () => {
    await svc().scheduleRehunt(input);
    expect((await svc().rehuntState(input.resourceRef))!.attempts).toBe(1);
    await svc().clearRehunt(input.resourceRef);
    expect(await svc().rehuntState(input.resourceRef)).toBeNull();
    expect((await svc().scheduleRehunt(input)).attempts).toBe(1);
  });

  it("records the representation so a re-Hunt targets the right format/slot", async () => {
    await svc().scheduleRehunt({ ...input, resourceRef: "book-work:w1", representation: "epub" });
    const due = await svc().dueRehunts(new Date(Date.now() + 60 * 60 * 1000));
    expect(due.find((r) => r.resourceRef === "book-work:w1")!.representation).toBe("epub");
  });

  it("clears only the reviewed resource inside the caller's transaction and rolls back with it", async () => {
    await svc().scheduleRehunt(input);
    await svc().scheduleRehunt({ ...input, resourceRef: "movie:other" });
    await expect(ctx.handle.db.transaction().execute(async trx => {
      await svc().clearRehunt(input.resourceRef, trx);
      throw new Error("rollback-reset");
    })).rejects.toThrow("rollback-reset");
    expect(await svc().rehuntState(input.resourceRef)).not.toBeNull();
    await ctx.handle.db.transaction().execute(trx => svc().clearRehunt(input.resourceRef, trx));
    expect(await svc().rehuntState(input.resourceRef)).toBeNull();
    expect(await svc().rehuntState("movie:other")).not.toBeNull();
  });
});
