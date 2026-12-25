import { describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSqliteDb, migrateToLatest, sql } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository } from "@mediarr/domain";
import { DEFAULT_TEMPLATES } from "@mediarr/naming";
import { captureMusicImportBinding, assertMusicImportBinding } from "./binding.js";
import {
  assertMusicImportTemplates,
  readMusicImportNaming,
  readMusicImportTemplates,
} from "./import-naming.js";

describe.each(await testDialects())("stored Music naming [$name]", ({ name, create }) => {
  it("defaults only absent keys and preserves legacy binding bytes", async () => {
    const ctx = await create();
    try {
      const db = ctx.handle.db,
        music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Artist" });
      const album = await music.addAlbum(artist, {
        title: "Album",
        tracks: [{ disc: 1, track: 1, title: "Track" }],
      });
      const binding = await captureMusicImportBinding(db, album.albumId);
      const before = JSON.stringify(binding);
      const defaults = {
        artistFolder: DEFAULT_TEMPLATES.artistFolder,
        albumFolder: DEFAULT_TEMPLATES.albumFolder,
        trackFile: DEFAULT_TEMPLATES.trackFile,
        multiDiscTrackFile: DEFAULT_TEMPLATES.multiDiscTrackFile,
      };
      expect(await readMusicImportTemplates(db)).toEqual(defaults);
      await db
        .insertInto("app_settings")
        .values({
          key: "naming.albumFolder",
          value: "Managed {Album}",
          updated_at: new Date().toISOString(),
        })
        .execute();
      const result = await readMusicImportNaming(db, binding, (trx) =>
        assertMusicImportBinding(trx, binding)
      );
      expect(result.templates).toEqual({ ...defaults, albumFolder: "Managed {Album}" });
      expect(result.editionName).toBeNull();
      expect(JSON.stringify(await captureMusicImportBinding(db, album.albumId))).toBe(before);
      await expect(assertMusicImportTemplates(db, defaults)).rejects.toThrow(/changed/);
      for (const invalid of [
        "",
        " ",
        "Bad\u0000",
        "{Unknown}",
        "x".repeat(1001),
        "x".repeat(4001),
      ]) {
        if (name === "postgres" && invalid.includes("\u0000")) {
          const before = await db.selectFrom("app_settings").selectAll().orderBy("key").execute();
          await expect(
            db
              .updateTable("app_settings")
              .set({ value: invalid })
              .where("key", "=", "naming.albumFolder")
              .execute()
          ).rejects.toMatchObject({ code: "22021" });
          expect(await db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(
            before
          );
          continue;
        }
        await db
          .updateTable("app_settings")
          .set({ value: invalid })
          .where("key", "=", "naming.albumFolder")
          .execute();
        await expect(readMusicImportTemplates(db)).rejects.toThrow(/review/);
      }
      if (name === "sqlite") {
        await sql`update app_settings set value = cast('{Album}' as blob) where key = 'naming.albumFolder'`.execute(
          db
        );
        await expect(readMusicImportTemplates(db)).rejects.toThrow(/review/);
      }
    } finally {
      await ctx.cleanup();
    }
  });
});
it("keeps templates in the same snapshot as edition/binding during external A-B-A", async () => {
  const temp = await mkdtemp(path.join(tmpdir(), "mediarr-import-naming-"));
  const first = createSqliteDb(path.join(temp, "fixture.db")),
    second = createSqliteDb(path.join(temp, "fixture.db"));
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
      .insertInto("app_settings")
      .values({
        key: "naming.albumFolder",
        value: "A {Album}",
        updated_at: new Date().toISOString(),
      })
      .execute();
    const binding = await captureMusicImportBinding(db, album.albumId);
    const result = await readMusicImportNaming(db, binding, async (trx) => {
      await assertMusicImportBinding(trx, binding);
      await second.db
        .updateTable("app_settings")
        .set({ value: "B {Album}" })
        .where("key", "=", "naming.albumFolder")
        .execute();
    });
    expect(result.templates.albumFolder).toBe("A {Album}");
    expect((await readMusicImportTemplates(second.db)).albumFolder).toBe("B {Album}");
    await second.db
      .updateTable("app_settings")
      .set({ value: "A {Album}" })
      .where("key", "=", "naming.albumFolder")
      .execute();
    expect(await captureMusicImportBinding(db, album.albumId)).toEqual(binding);
  } finally {
    await second.destroy();
    await first.destroy();
    if (
      path.dirname(temp) !== path.resolve(tmpdir()) ||
      !path.basename(temp).startsWith("mediarr-import-naming-")
    )
      throw new Error("Refusing cleanup outside disposable import-naming fixture");
    await rm(temp, { recursive: true, force: true });
  }
});
