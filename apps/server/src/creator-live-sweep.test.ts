import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { CreatorRepository, type ItemMetadata } from "@mediarr/creator";
import { recordPendingVod, sweepPendingVods } from "./services/creatorLiveSweep.js";

let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

const media = async (id: string) =>
  (
    await new CreatorRepository(ctx.handle.db).upsertMedia({
      providerMediaId: id,
      creatorIdentityId: null,
      title: id,
      url: `https://www.youtube.com/watch?v=${id}`,
      contentKind: "livestream",
      liveStatus: "is_live",
      publishedAt: null,
      durationSeconds: null,
    })
  ).id;

describe("livestream final-VOD lifecycle", () => {
  it("waits while live, acquires the final VOD once ended, and gives up after two weeks", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const ended = await media("ended");
    const live = await media("still-live");
    const stale = await media("stale");
    const broken = await media("broken");
    for (const id of [ended, live, stale, broken]) await recordPendingVod(db, id, "archive", null);
    await recordPendingVod(db, ended, "archive", null); // idempotent
    await db
      .updateTable("creator_pending_vods")
      .set({ created_at: "2026-01-01T00:00:00.000Z" })
      .where("media_identity_id", "=", stale)
      .execute();
    const acquired: string[] = [];
    const result = await sweepPendingVods({
      db,
      now: new Date("2026-10-23T00:00:00.000Z"),
      extractor: {
        probe: async (url: string) => {
          if (url.includes("broken")) throw new Error("rate limited");
          return {
            liveStatus: url.includes("ended") ? "was_live" : "is_live",
            durationSeconds: 3600,
          } as ItemMetadata;
        },
      },
      enqueueAcquire: async (mediaId) => {
        acquired.push(mediaId);
      },
    });
    expect(acquired).toEqual([ended]);
    expect(result).toEqual({ acquired: 1, waiting: 2, gaveUp: 1 });
    const left = await db.selectFrom("creator_pending_vods").selectAll().execute();
    expect(left.map((row) => row.media_identity_id).sort()).toEqual([broken, live, stale].sort());
    expect(left.find((row) => row.media_identity_id === stale)?.gave_up_at).not.toBeNull();
    const endedRow = await db
      .selectFrom("creator_media")
      .select(["live_status", "duration_seconds"])
      .where("identity_id", "=", ended)
      .executeTakeFirstOrThrow();
    expect(endedRow).toEqual({ live_status: "was_live", duration_seconds: 3600 });
  });
});
