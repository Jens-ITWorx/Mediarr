import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { activityDigest, digestBucket } from "./services/activityDigest.js";
import { AttentionInbox } from "./services/operations.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

async function event(db: Db, type: string, occurredAt: string, resourceRef: string | null = null) {
  await db
    .insertInto("events")
    .values({
      id: crypto.randomUUID(),
      type,
      occurred_at: occurredAt,
      correlation_id: null,
      resource_ref: resourceRef,
      job_id: null,
      payload: "{}",
    })
    .execute();
}

describe("activity digest (SN007 / OP024)", () => {
  it("sorts event types into buckets and ignores routine noise", () => {
    expect(digestBucket("grab.sent")).toBe("grabbed");
    expect(digestBucket("rss.grabbed")).toBe("grabbed");
    expect(digestBucket("import.completed")).toBe("imported");
    expect(digestBucket("podcast.episode.imported")).toBe("imported");
    expect(digestBucket("import.failed")).toBe("failed");
    expect(digestBucket("download.outcome_failed")).toBe("failed");
    expect(digestBucket("acquire.suppressed")).toBe("held_back");
    expect(digestBucket("job.admission_denied")).toBe("held_back");
    expect(digestBucket("storage.deletion.reconciliation_required")).toBe("needs_review");
    expect(digestBucket("podcast.episode.blocked")).toBe("needs_review");
    expect(digestBucket("job.started")).toBeNull();
    expect(digestBucket("search.started")).toBeNull();
  });

  it("counts only the window, keeps buckets in a fixed order and reports the attention inbox", async () => {
    const ctx = await createSqliteTestDb();
    cleanups.push(() => ctx.cleanup());
    const db = ctx.handle.db;
    await event(db, "grab.sent", hoursAgo(30)); // outside the window
    await event(db, "grab.sent", hoursAgo(5));
    await event(db, "rss.grabbed", hoursAgo(4));
    await event(db, "import.completed", hoursAgo(3));
    await event(db, "import.failed", hoursAgo(2));
    await event(db, "acquire.suppressed", hoursAgo(1));
    await event(db, "job.started", hoursAgo(1));
    await new AttentionInbox(db).raise({
      fingerprint: "fixture",
      kind: "health",
      severity: "critical",
      title: "Fixture problem",
      source: "test",
      explanation: { what: "w", why: "y", impact: "i", dataSafety: "d", attempted: "a", recommended: "r" },
    } as never);

    const digest = await activityDigest(db, { since: hoursAgo(24), hidePrivate: false });
    expect(digest.groups.map((group) => [group.bucket, group.count])).toEqual([
      ["grabbed", 2],
      ["imported", 1],
      ["failed", 1],
      ["held_back", 1],
    ]);
    expect(digest.groups[0]!.types).toEqual([
      { type: "grab.sent", count: 1 },
      { type: "rss.grabbed", count: 1 },
    ]);
    expect(digest.attention).toEqual({ opened: 1, open: 1, critical: 1 });
    expect(digest.truncated).toBe(false);
  });

  it("hides adult-scoped events from a viewer without adult access", async () => {
    const ctx = await createSqliteTestDb();
    cleanups.push(() => ctx.cleanup());
    const db = ctx.handle.db;
    await event(db, "import.completed", hoursAgo(1), "adult-scene:1");
    await event(db, "import.completed", hoursAgo(1), "movie:1");
    const scoped = await activityDigest(db, { since: hoursAgo(24), hidePrivate: true });
    const full = await activityDigest(db, { since: hoursAgo(24), hidePrivate: false });
    expect(full.groups[0]!.count).toBe(2);
    expect(scoped.groups[0]!.count).toBe(1);
  });
});
