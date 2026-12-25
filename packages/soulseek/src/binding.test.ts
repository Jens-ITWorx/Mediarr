import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MusicRepository } from "@mediarr/domain";
import { up as addEditionCredits, down as removeEditionCredits } from "../../database/src/migrations/0098_music_edition_artist_credits.js";
import { up as addMediaFormats, down as removeMediaFormats } from "../../database/src/migrations/0324_music_edition_media_formats.js";
import {
  assertCompletedMusicImportBinding,
  assertMusicImportBinding,
  captureMusicImportBinding,
  MusicImportBindingError,
} from "./binding.js";

let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});
async function seed() {
  const music = new MusicRepository(ctx.handle.db);
  const artistId = await music.createArtist({ name: "Bound artist" });
  return {
    artistId,
    ...(await music.addAlbum(artistId, {
      title: "Bound album",
      tracks: [{ disc: 1, track: 1, title: "Bound track", durationSeconds: 60 }],
    })),
  };
}

describe("Music import target binding", () => {
  it("preserves the historical display name only for completed proof, never fresh import admission", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    const historical = await captureMusicImportBinding(db, target.albumId);
    const original = JSON.stringify(historical);
    await db.updateTable("artists").set({ name: "Reviewed artist display" })
      .where("identity_id", "=", target.artistId).execute();
    const current = await captureMusicImportBinding(db, target.albumId);
    expect(current.artist).toBe("Reviewed artist display");
    expect(current.revision).not.toBe(historical.revision);
    await expect(assertMusicImportBinding(db, historical)).rejects.toThrow(/target changed/);
    await expect(db.transaction().execute((trx) =>
      assertCompletedMusicImportBinding(trx, historical)
    )).resolves.toBeUndefined();
    expect(JSON.stringify(historical)).toBe(original);
    await db.updateTable("artists").set({ sort_name: "Changed ordering witness" })
      .where("identity_id", "=", target.artistId).execute();
    await expect(db.transaction().execute((trx) =>
      assertCompletedMusicImportBinding(trx, historical)
    )).rejects.toThrow(MusicImportBindingError);
  });

  for (const table of ["album_editions", "external_aliases"] as const) {
    it(`retains genuine v1 evidence after an additive ${table} schema change`, async () => {
      const target = await seed();
      const db = ctx.handle.db;
      await new IdentityRepository(db).setExternalAlias(target.albumId, {
        provider: "musicbrainz",
        namespace: "release-group",
        value: randomUUID(),
      });
      // Reconstruct actual pre-credit raw rows, not a hash containing a future schema column.
      await removeMediaFormats(db as unknown as Parameters<typeof removeMediaFormats>[0]);
      await removeEditionCredits(db as unknown as Parameters<typeof removeEditionCredits>[0]);
      // Reconstruct the pre-extension algorithm from raw rows, independently of the current reader.
      const album = await db
        .selectFrom("album_groups")
        .select(["identity_id", "artist_identity_id", "title", "release_year", "album_type"])
        .where("identity_id", "=", target.albumId)
        .executeTakeFirstOrThrow();
      const artist = await db
        .selectFrom("artists")
        .select(["identity_id", "name", "sort_name"])
        .where("identity_id", "=", target.artistId)
        .executeTakeFirstOrThrow();
      const editions = await db
        .selectFrom("album_editions")
        .selectAll()
        .where("album_group_identity_id", "=", target.albumId)
        .orderBy("id").execute();
      const tracks = await db
        .selectFrom("tracks")
        .select([
          "id", "album_edition_id", "disc_number", "track_number", "title",
          "recording_external_id", "duration_seconds",
        ])
        .where("album_edition_id", "=", target.editionId)
        .orderBy("id").execute();
      const aliases = await db
        .selectFrom("external_aliases")
        .selectAll()
        .where("identity_id", "in", [target.albumId, target.artistId])
        .orderBy("id").execute();
      const legacyRevision = createHash("sha256")
        .update(JSON.stringify({ album, artist, editions, tracks, aliases }))
        .digest("hex");
      const historical = await captureMusicImportBinding(db, target.albumId);
      expect(historical.revision).toBe(legacyRevision);
      await addEditionCredits(db as unknown as Parameters<typeof addEditionCredits>[0]);
      await addMediaFormats(db as unknown as Parameters<typeof addMediaFormats>[0]);
      await db.schema.alterTable(table).addColumn("future_evidence", "text").execute();

      expect(await captureMusicImportBinding(db, target.albumId)).toEqual(historical);
      await expect(assertMusicImportBinding(db, historical)).resolves.toBeUndefined();
      await db.transaction().execute(async (trx) => {
        await trx.updateTable("album_groups").set({ title: "Reviewed title" })
          .where("identity_id", "=", target.albumId)
          .execute();
        await expect(assertCompletedMusicImportBinding(trx, historical)).resolves.toBeUndefined();
      });
      await db.updateTable("album_editions").set({ external_release_id: "Changed identity" })
        .where("id", "=", target.editionId)
        .execute();
      await expect(assertMusicImportBinding(db, historical)).rejects.toThrow(/changed/);
      await expect(db.transaction().execute((trx) =>
        assertCompletedMusicImportBinding(trx, historical)
      )).rejects.toThrow(/ownership changed/);
    });
  }

  it("accepts64 editions but refuses65 even when one default exists", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    const edition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("album_editions")
      .values(Array.from({ length: 63 }, () => ({ ...edition, id: randomUUID(), is_default: 0 })))
      .execute();
    await expect(captureMusicImportBinding(db, target.albumId)).resolves.toMatchObject({
      editionId: target.editionId,
    });
    await db
      .insertInto("album_editions")
      .values({ ...edition, id: randomUUID(), is_default: 0 })
      .execute();
    await expect(captureMusicImportBinding(db, target.albumId)).rejects.toThrow(/ambiguous/);
  });

  it("accepts10000 tracks but refuses10001 instead of silently truncating a target", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    const track = await db
      .selectFrom("tracks")
      .selectAll()
      .where("album_edition_id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    for (let start = 2; start <= 10_000; start += 200) {
      await db
        .insertInto("tracks")
        .values(
          Array.from({ length: Math.min(200, 10_001 - start) }, (_, i) => ({
            ...track,
            id: randomUUID(),
            track_number: start + i,
          }))
        )
        .execute();
    }
    expect((await captureMusicImportBinding(db, target.albumId)).tracks).toHaveLength(10_000);
    await db
      .insertInto("tracks")
      .values({ ...track, id: randomUUID(), track_number: 10_001 })
      .execute();
    await expect(captureMusicImportBinding(db, target.albumId)).rejects.toThrow(/complete bounded/);
  });

  it("captures only the default edition and preserves real duration evidence", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    const edition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    const alternative = randomUUID();
    await db
      .insertInto("album_editions")
      .values({ ...edition, id: alternative, is_default: 0 })
      .execute();
    await new MusicRepository(db).addTracks(alternative, [
      { disc: 1, track: 1, title: "Alternative" },
    ]);
    const binding = await captureMusicImportBinding(db, target.albumId);
    expect(binding.editionId).toBe(target.editionId);
    expect(binding.tracks).toEqual([
      {
        id: target.trackIds[0],
        discNumber: 1,
        trackNumber: 1,
        title: "Bound track",
        durationSeconds: 60,
      },
    ]);
    await expect(assertMusicImportBinding(db, binding)).resolves.toBeUndefined();
  });

  for (const field of ["artist", "album", "edition", "track", "alias"] as const) {
    it(`rejects changed ${field} evidence`, async () => {
      const target = await seed();
      const db = ctx.handle.db;
      const binding = await captureMusicImportBinding(db, target.albumId);
      if (field === "artist")
        await db
          .updateTable("artists")
          .set({ name: "Changed" })
          .where("identity_id", "=", target.artistId)
          .execute();
      if (field === "album")
        await db
          .updateTable("album_groups")
          .set({ title: "Changed" })
          .where("identity_id", "=", target.albumId)
          .execute();
      if (field === "edition")
        await db
          .updateTable("album_editions")
          .set({ external_release_id: "changed" })
          .where("id", "=", target.editionId)
          .execute();
      if (field === "track")
        await db
          .updateTable("tracks")
          .set({ duration_seconds: 70 })
          .where("album_edition_id", "=", target.editionId)
          .execute();
      if (field === "alias")
        await new IdentityRepository(db).setExternalAlias(target.albumId, {
          provider: "musicbrainz",
          namespace: "release",
          value: randomUUID(),
        });
      await expect(assertMusicImportBinding(db, binding)).rejects.toThrow(/changed/);
    });
  }

  it("rejects modified transfer payload even when its revision was retained", async () => {
    const target = await seed();
    const binding = await captureMusicImportBinding(ctx.handle.db, target.albumId);
    binding.tracks[0]!.title = "Injected title";
    await expect(assertMusicImportBinding(ctx.handle.db, binding)).rejects.toThrow(/changed/);
  });

  it("ignores monitoring changes but does not resolve ambiguous defaults", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    const binding = await captureMusicImportBinding(db, target.albumId);
    await db
      .updateTable("tracks")
      .set({ monitored: 0 })
      .where("album_edition_id", "=", target.editionId)
      .execute();
    await expect(assertMusicImportBinding(db, binding)).resolves.toBeUndefined();
    const edition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("id", "=", target.editionId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto("album_editions")
      .values({ ...edition, id: randomUUID() })
      .execute();
    await expect(captureMusicImportBinding(db, target.albumId)).rejects.toThrow(/ambiguous/);
  });

  it("refuses absent or invalid track positions before acquisition", async () => {
    const target = await seed();
    const db = ctx.handle.db;
    await db
      .updateTable("tracks")
      .set({ track_number: 0 })
      .where("album_edition_id", "=", target.editionId)
      .execute();
    await expect(captureMusicImportBinding(db, target.albumId)).rejects.toThrow(/ambiguous/);
    await db.deleteFrom("tracks").where("album_edition_id", "=", target.editionId).execute();
    await expect(captureMusicImportBinding(db, target.albumId)).rejects.toThrow(/complete bounded/);
  });
});
