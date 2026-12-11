import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";
import { MusicRepository } from "./music.js";

for (const dialect of await testDialects())
  describe(`Album library pagination [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let music: MusicRepository;
    const expected: { id: string; year: number | null }[] = [];
    beforeAll(async () => {
      ctx = await dialect.create();
      music = new MusicRepository(ctx.handle.db);
      const artist = await music.createArtist({ name: "Literal 100%_! Artist" });
      for (let i = 0; i < 205; i++) {
        const year = i % 3 === 0 ? null : 2000;
        const { albumId } = await music.addAlbum(artist, {
          title: i === 5 ? "A 50%_! title" : `Album ${i}`,
          ...(year === null ? {} : { releaseYear: year }),
          tracks: [],
        });
        if (i % 2 === 0)
          await ctx.handle.db
            .updateTable("album_groups")
            .set({ monitored: 0 })
            .where("identity_id", "=", albumId)
            .execute();
        expected.push({ id: albumId, year });
      }
    });
    afterAll(async () => {
      await ctx?.cleanup();
    });
    it("reads all 205 tied albums exactly once, with null years first and identity tie-break", async () => {
      const pages = await Promise.all(
        [0, 100, 200].map((offset) => music.listAlbumsPage({ limit: 100, offset }))
      );
      expect(pages.map((page) => page.albums.length)).toEqual([100, 100, 5]);
      for (const page of pages) expect([page.total, page.filteredTotal]).toEqual([205, 205]);
      const ids = pages.flatMap((page) => page.albums.map((album) => album.identityId));
      expect(new Set(ids).size).toBe(205);
      expect(ids).toEqual(
        [...expected]
          .sort(
            (a, b) => Number(a.year !== null) - Number(b.year !== null) || a.id.localeCompare(b.id)
          )
          .map((row) => row.id)
      );
      expect((await music.listAlbumsPage({ limit: 100, offset: 205 })).albums).toEqual([]);
    });
    it("searches titles/artists literally and combines monitoring with accurate counts", async () => {
      const title = await music.listAlbumsPage({
        limit: 20,
        offset: 0,
        q: "50%_!",
        monitored: "true",
      });
      expect(title.albums.map((a) => a.title)).toEqual(["A 50%_! title"]);
      expect([title.total, title.filteredTotal]).toEqual([205, 1]);
      expect(
        (
          await music.listAlbumsPage({
            limit: 20,
            offset: 0,
            q: "literal 100%_! artist",
            monitored: "false",
          })
        ).filteredTotal
      ).toBe(103);
      expect(
        (await music.listAlbumsPage({ limit: 20, offset: 0, q: "nonexistent%" })).filteredTotal
      ).toBe(0);
    });
    it("filters and counts albums with some but not all track files (OM004)", async () => {
      const artist = await music.createArtist({ name: "Zz Completeness" });
      const tracks = [
        { disc: 1, track: 1, title: "One" },
        { disc: 1, track: 2, title: "Two" },
      ];
      const partial = await music.addAlbum(artist, { title: "Zz Partial", tracks });
      const full = await music.addAlbum(artist, { title: "Zz Full", tracks });
      await music.addAlbum(artist, { title: "Zz Empty", tracks });
      await music.addAlbum(artist, { title: "Zz No tracks", tracks: [] });
      const files = new FileAssetRepository(ctx.handle.db);
      const one = await files.upsertByPath({ path: "/fixture/partial-1.flac", sizeBytes: 10 });
      await music.mapFileToTracks(one.id, [partial.trackIds[0]!]);
      for (const [index, trackId] of full.trackIds.entries()) {
        const file = await files.upsertByPath({ path: `/fixture/full-${index}.flac`, sizeBytes: 10 });
        await music.mapFileToTracks(file.id, [trackId]);
      }
      const page = await music.listAlbumsPage({ limit: 20, offset: 0, q: "Zz ", complete: "incomplete" });
      expect(page.albums.map((a) => a.title)).toEqual(["Zz Partial"]);
      expect(page.albums[0]).toMatchObject({ trackCount: 2, presentTrackCount: 1 });
      expect(page.incompleteTotal).toBe(1);
      const all = await music.listAlbumsPage({ limit: 20, offset: 0, q: "Zz " });
      expect(all.filteredTotal).toBe(4);
      expect(all.incompleteTotal).toBe(1);
      expect(all.albums.find((a) => a.title === "Zz Full")).toMatchObject({ trackCount: 2, presentTrackCount: 2 });
      expect(all.albums.find((a) => a.title === "Zz No tracks")).toMatchObject({ trackCount: 0, presentTrackCount: 0 });
      // a missing file no longer counts as present
      await ctx.handle.db.updateTable("file_assets").set({ missing_since: "2026-11-06T00:00:00.000Z" }).where("id", "=", one.id).execute();
      expect((await music.listAlbumsPage({ limit: 20, offset: 0, q: "Zz ", complete: "incomplete" })).albums).toEqual([]);
    });
  });
