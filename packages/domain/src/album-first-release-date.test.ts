import { beforeEach, afterEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "./music.js";
import { MetadataRepository } from "./metadata.js";
import {
  getLibraryMetadata,
  saveLibraryMetadata,
  unlockLibraryMetadata,
} from "./library-metadata.js";

describe.each(await testDialects())("Album first release date [$name]", ({ create }) => {
  let ctx: TestDbContext, albumId: string;
  beforeEach(async () => {
    ctx = await create();
    const music = new MusicRepository(ctx.handle.db);
    const artist = await music.createArtist({ name: "Date fixture" });
    ({ albumId } = await music.addAlbum(artist, {
      title: "Original",
      releaseYear: 2001,
      tracks: [],
    }));
  });
  afterEach(async () => ctx.cleanup());
  const review = () => getLibraryMetadata(ctx.handle.db, "album", albumId);
  it.each(["2001", "2001-02", "2001-02-28"])(
    "retains reviewed precision %s and manual provenance",
    async (date) => {
      const before = await review();
      expect(before).toMatchObject({ firstReleaseDate: null, fields: { firstReleaseDate: null } });
      const saved = await saveLibraryMetadata(ctx.handle.db, "album", albumId, before.revision, {
        firstReleaseDate: date,
      });
      expect(saved).toMatchObject({
        firstReleaseDate: date,
        fields: { firstReleaseDate: { value: date, locked: true, sourceProvider: "manual" } },
      });
      expect(saved.revision).not.toBe(before.revision);
      await expect(
        saveLibraryMetadata(ctx.handle.db, "album", albumId, before.revision, {
          firstReleaseDate: null,
        })
      ).rejects.toMatchObject({ statusCode: 409 });
    }
  );
  it.each([
    "2001-02-29",
    "1900-02-29",
    "0000",
    "2001-13",
    "2001-04-31",
    "2001-2",
    " 2001",
    "2001\n",
    "2001-01-01junk",
  ])("rejects invalid precise date %s without writes", async (date) => {
    const before = await review();
    await expect(
      saveLibraryMetadata(ctx.handle.db, "album", albumId, before.revision, {
        title: "Must not apply",
        firstReleaseDate: date,
      })
    ).rejects.toThrow("date");
    expect(await review()).toEqual(before);
    expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual([]);
  });
  it("changes the reviewed year/date pair atomically and permits explicit date clearing", async () => {
    const saved = await saveLibraryMetadata(
      ctx.handle.db,
      "album",
      albumId,
      (await review()).revision,
      { year: 2000, firstReleaseDate: "2000-02-29" }
    );
    expect(saved).toMatchObject({ year: 2000, firstReleaseDate: "2000-02-29" });
    await expect(
      saveLibraryMetadata(ctx.handle.db, "album", albumId, saved.revision, { year: 2002 })
    ).rejects.toThrow("date");
    expect(await review()).toEqual(saved);
    expect(
      await saveLibraryMetadata(ctx.handle.db, "album", albumId, saved.revision, {
        year: null,
        firstReleaseDate: null,
      })
    ).toMatchObject({ year: null, firstReleaseDate: null });
  });
  it("holds conflicting unlocked provider dates and years instead of weakening canonical coherence", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    expect(
      await metadata.setField(albumId, "firstReleaseDate", "2002-01", { provider: "musicbrainz" })
    ).toEqual({ applied: false });
    expect((await review()).firstReleaseDate).toBeNull();
    await metadata.setField(albumId, "firstReleaseDate", "2001-03", { provider: "musicbrainz" });
    const before = await review();
    expect(await metadata.setField(albumId, "year", 2002, { provider: "musicbrainz" })).toEqual({
      applied: false,
    });
    expect(await review()).toEqual(before);
    expect(await metadata.getCandidates(albumId, "year")).toContainEqual(
      expect.objectContaining({ value: 2002 })
    );
  });
  it("preserves manual date lock, then explicit unlock allows a coherent provider update", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    const saved = await saveLibraryMetadata(
      ctx.handle.db,
      "album",
      albumId,
      (await review()).revision,
      { firstReleaseDate: "2001" }
    );
    expect(
      await metadata.setField(albumId, "firstReleaseDate", "2001-02", { provider: "musicbrainz" })
    ).toEqual({ applied: false });
    expect(await review()).toEqual(saved);
    await unlockLibraryMetadata(
      ctx.handle.db,
      "album",
      albumId,
      saved.revision,
      "firstReleaseDate"
    );
    expect(
      await metadata.setField(albumId, "firstReleaseDate", "2001-02", { provider: "musicbrainz" })
    ).toEqual({ applied: true });
    expect((await review()).firstReleaseDate).toBe("2001-02");
  });
  it("never clears known precise evidence from an unknown generic provider date", async () => {
    const metadata = new MetadataRepository(ctx.handle.db);
    await metadata.setField(albumId, "firstReleaseDate", "2001-03", { provider: "musicbrainz" });
    const before = await review();
    expect(
      await metadata.setField(albumId, "firstReleaseDate", null, { provider: "musicbrainz" })
    ).toEqual({ applied: false });
    expect(await review()).toEqual(before);
  });
});
