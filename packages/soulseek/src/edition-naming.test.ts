import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSqliteDb, migrateToLatest, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { captureMusicImportBinding, assertMusicImportBinding } from "./binding.js";
import { readMusicImportEditionName } from "./edition-naming.js";

describe.each(await testDialects())("Music edition naming [$name]", ({ name, create }) => {
  it("reads exact naming evidence in the binding snapshot without changing wire bytes", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db,
        music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Artist" });
      const album = await music.addAlbum(artist, {
        title: "Album",
        tracks: [{ disc: 1, track: 1, title: "Track" }],
      });
      for (const editionName of [null, "Deluxe"]) {
        await db
          .updateTable("album_editions")
          .set({ name: editionName })
          .where("id", "=", album.editionId)
          .execute();
        const binding = await captureMusicImportBinding(db, album.albumId);
        const bytes = JSON.stringify(binding);
        expect(
          await readMusicImportEditionName(db, binding, async (snapshot) => {
            expect(snapshot.isTransaction).toBe(true);
            await assertMusicImportBinding(snapshot, binding);
          })
        ).toBe(editionName);
        expect(JSON.stringify(await captureMusicImportBinding(db, album.albumId))).toBe(bytes);
      }
      for (const invalid of ["", "  ", "Bad\u0000", "x".repeat(1001), "x".repeat(4001)]) {
        if (name === "postgres" && invalid.includes("\u0000")) {
          const before = await db.selectFrom("album_editions").selectAll().orderBy("id").execute();
          await expect(
            db
              .updateTable("album_editions")
              .set({ name: invalid })
              .where("id", "=", album.editionId)
              .execute()
          ).rejects.toMatchObject({ code: "22021" });
          expect(await db.selectFrom("album_editions").selectAll().orderBy("id").execute()).toEqual(
            before
          );
          continue;
        }
        await db
          .updateTable("album_editions")
          .set({ name: invalid })
          .where("id", "=", album.editionId)
          .execute();
        const binding = await captureMusicImportBinding(db, album.albumId);
        await expect(
          readMusicImportEditionName(db, binding, (trx) => assertMusicImportBinding(trx, binding))
        ).rejects.toThrow(/invalid|limit/);
      }
      if (name === "sqlite") {
        await sql`update album_editions set name = cast('Deluxe' as blob) where id = ${album.editionId}`.execute(
          db
        );
        const binding = await captureMusicImportBinding(db, album.albumId);
        await expect(
          readMusicImportEditionName(db, binding, (trx) => assertMusicImportBinding(trx, binding))
        ).rejects.toThrow(/invalid|limit/);
      }
      await expect(
        readMusicImportEditionName(
          db,
          { albumIdentityId: randomUUID(), editionId: album.editionId },
          async () => {}
        )
      ).rejects.toThrow(/scope/);
    } finally {
      await ctx.cleanup();
    }
  });
});

it("does not mix an A binding with transient B naming evidence during an external A-B-A change", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "mediarr-edition-naming-"));
  const file = path.join(temp, "fixture.db");
  const first = createSqliteDb(file),
    second = createSqliteDb(file);
  try {
    const db = first.db;
    await migrateToLatest(db);
    const music = new MusicRepository(db);
    const artist = await music.createArtist({ name: "Artist" });
    const album = await music.addAlbum(artist, {
      title: "Album",
      tracks: [{ disc: 1, track: 1, title: "Track" }],
    });
    await db
      .updateTable("album_editions")
      .set({ name: "Edition A" })
      .where("id", "=", album.editionId)
      .execute();
    const binding = await captureMusicImportBinding(db, album.albumId);
    const result = await readMusicImportEditionName(db, binding, async (snapshot) => {
      await assertMusicImportBinding(snapshot, binding);
      await second.db
        .updateTable("album_editions")
        .set({ name: "Transient B" })
        .where("id", "=", album.editionId)
        .execute();
    });
    expect(result).toBe("Edition A");
    expect(
      (
        await second.db
          .selectFrom("album_editions")
          .select("name")
          .where("id", "=", album.editionId)
          .executeTakeFirstOrThrow()
      ).name
    ).toBe("Transient B");
    await second.db
      .updateTable("album_editions")
      .set({ name: "Edition A" })
      .where("id", "=", album.editionId)
      .execute();
    expect(await captureMusicImportBinding(db, album.albumId)).toEqual(binding);
  } finally {
    await second.destroy();
    await first.destroy();
    if (
      path.dirname(temp) !== path.resolve(tmpdir()) ||
      !path.basename(temp).startsWith("mediarr-edition-naming-")
    )
      throw new Error("Refusing cleanup outside the disposable naming fixture");
    await rm(temp, { recursive: true, force: true });
  }
});
