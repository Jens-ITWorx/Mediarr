import { randomUUID } from "node:crypto";
import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { testDialects } from "./testing.js";
import { up, down } from "./migrations/0094_album_first_release_date.js";

describe.each(await testDialects())("Album date migration [$name]", ({ create }) => {
  it("does not promote legacy field evidence and refuses loss of reviewed date precision", async () => {
    const { handle, cleanup } = await create();
    try {
      const db = handle.db,
        migration = db as unknown as Kysely<unknown>,
        now = nowIso();
      const artist = randomUUID(),
        album = randomUUID();
      await down(migration);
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
          name: "Fixture",
          sort_name: "fixture",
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
          title: "Fixture",
          release_year: 2001,
          album_type: "album",
          monitored: 0,
        })
        .execute();
      await db
        .insertInto("metadata_fields")
        .values({
          identity_id: album,
          field: "firstReleaseDate",
          value: JSON.stringify("2001-02"),
          source_provider: "manual",
          source_id: null,
          fetched_at: now,
          confidence: 1,
          locked: 1,
          locked_at: now,
          stale: 0,
        })
        .execute();
      const evidence = await db.selectFrom("metadata_fields").selectAll().execute();
      await up(migration);
      expect(
        await db
          .selectFrom("album_groups")
          .select(["release_year", "first_release_date"])
          .executeTakeFirst()
      ).toEqual({ release_year: 2001, first_release_date: null });
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual(evidence);
      await db
        .updateTable("album_groups")
        .set({ first_release_date: "2001-02" })
        .where("identity_id", "=", album)
        .execute();
      await expect(down(migration)).rejects.toThrow("pre-date backup");
      expect(
        (await db.selectFrom("album_groups").select("first_release_date").executeTakeFirstOrThrow())
          .first_release_date
      ).toBe("2001-02");
      await db.updateTable("album_groups").set({ first_release_date: null }).execute();
      await down(migration);
      await up(migration);
      expect(await db.selectFrom("metadata_fields").selectAll().execute()).toEqual(evidence);
    } finally {
      await cleanup();
    }
  });
});
