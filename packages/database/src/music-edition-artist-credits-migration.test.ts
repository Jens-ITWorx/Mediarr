import { describe, expect, it } from "vitest";
import type { Kysely } from "kysely";
import { randomUUID } from "node:crypto";
import { testDialects } from "./testing.js";
import { nowIso } from "./index.js";
import { up, down } from "./migrations/0098_music_edition_artist_credits.js";

describe.each(await testDialects())("Edition artist credits migration [$name]", ({ create }) => {
  it("keeps old editions unknown and refuses evidence-losing downgrades", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db,
        migration = db as unknown as Kysely<unknown>,
        now = nowIso();
      const artist = randomUUID(),
        album = randomUUID(),
        edition = randomUUID();
      await db
        .insertInto("media_identities")
        .values([
          { id: artist, kind: "artist", created_at: now, updated_at: now },
          { id: album, kind: "album", created_at: now, updated_at: now },
        ])
        .execute();
      await db
        .insertInto("artists")
        .values({
          identity_id: artist,
          name: "Owner",
          sort_name: "owner",
          monitored: 0,
          added_at: now,
          updated_at: now,
        })
        .execute();
      await db
        .insertInto("album_groups")
        .values({
          identity_id: album,
          artist_identity_id: artist,
          title: "Legacy",
          release_year: null,
          album_type: "album",
          monitored: 0,
        })
        .execute();
      await db
        .insertInto("album_editions")
        .values({
          id: edition,
          album_group_identity_id: album,
          name: null,
          is_default: 1,
          disc_count: 1,
          external_release_id: null,
        })
        .execute();
      const before = await db.selectFrom("album_editions").selectAll().execute();
      await down(migration);
      await up(migration);
      expect(await db.selectFrom("album_editions").selectAll().execute()).toEqual(before);
      await db.updateTable("album_editions").set({ artist_credits: "retained evidence" }).execute();
      await expect(down(migration)).rejects.toThrow(/pre-credit backup/);
      expect(
        (await db.selectFrom("album_editions").select("artist_credits").executeTakeFirstOrThrow())
          .artist_credits
      ).toBe("retained evidence");
    } finally {
      await ctx.cleanup();
    }
  });
});
