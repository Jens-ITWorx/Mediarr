import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { MusicRepository, withMusicEditionWrite } from "./music.js";

describe.each(await testDialects())("Music pending import admission [$name]", ({ create }) => {
  let ctx: TestDbContext;
  let editionId: string;
  let trackId: string;
  beforeEach(async () => {
    ctx = await create();
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Pending artist" });
    const result = await music.addAlbum(artist, { title: "Pending album", tracks: [{ disc: 1, track: 1, title: "Original" }] });
    editionId = result.editionId;
    trackId = result.trackIds[0]!;
  });
  afterEach(async () => ctx.cleanup());
  async function intent(db: Db, status: "pending" | "completed") {
    const id = randomUUID();
    const now = nowIso();
    await db.insertInto("import_plans").values({ id, status: "planned", plan: "{}", correlation_id: randomUUID(),
      created_at: now, updated_at: now, completed_at: null, error: null, op_count: 0 }).execute();
    await db.insertInto("music_import_fulfillments").values({ plan_id: id, transfer_id: randomUUID(),
      edition_id: editionId, track_id: trackId, payload: "{}", status, file_asset_id: null,
      created_at: now, completed_at: status === "completed" ? now : null }).execute();
    return id;
  }
  it("blocks replacement for a pending intent but permits generic admission for recovery", async () => {
    const db = ctx.handle.db;
    await intent(db, "pending");
    const before = await db.selectFrom("tracks").selectAll().execute();
    expect(await withMusicEditionWrite(db, editionId, async () => "recovery admitted")).toBe("recovery admitted");
    await expect(new MusicRepository(db).replaceEditionTracks(editionId, []))
      .rejects.toMatchObject({ name: "MusicEditionWriteError", statusCode: 409 });
    expect(await db.selectFrom("tracks").selectAll().execute()).toEqual(before);
  });
  it("does not let completed historical intents block replacement or remove their provenance", async () => {
    const db = ctx.handle.db;
    await intent(db, "completed");
    const before = await db.selectFrom("music_import_fulfillments").selectAll().execute();
    expect(await new MusicRepository(db).replaceEditionTracks(editionId, [])).toMatchObject({ replaced: true });
    expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual(before);
  });
  it("sees pending intents created by its caller and rolls all caller work back", async () => {
    const db = ctx.handle.db;
    await expect(db.transaction().execute(async (trx) => {
      await intent(trx, "pending");
      await new MusicRepository(trx).replaceEditionTracks(editionId, []);
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(await db.selectFrom("music_import_fulfillments").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("import_plans").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("tracks").select("id").execute()).toEqual([{ id: trackId }]);
  });
});
