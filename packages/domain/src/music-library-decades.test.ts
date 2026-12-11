import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MusicRepository } from "./music.js";

/** OM022: decade chips count albums per decade within the other filters and filter the page. */
for (const dialect of await testDialects())
  describe(`Music library decade chips [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let music: MusicRepository;
    beforeAll(async () => {
      ctx = await dialect.create();
      music = new MusicRepository(ctx.handle.db);
      const band = await music.createArtist({ name: "Band" });
      const other = await music.createArtist({ name: "Other" });
      await music.addAlbum(band, { title: "Seventies", releaseYear: 1975, tracks: [] });
      await music.addAlbum(band, { title: "Late Seventies", releaseYear: 1979, tracks: [] });
      await music.addAlbum(band, { title: "Nineties", releaseYear: 1990, tracks: [] });
      await music.addAlbum(other, { title: "Twenties", releaseYear: 2024, tracks: [] });
      await music.addAlbum(other, { title: "Undated", tracks: [] });
    });
    afterAll(async () => {
      await ctx?.cleanup();
    });
    it("counts dated albums per decade and leaves undated albums out", async () => {
      const page = await music.listAlbumsPage({ limit: 10, offset: 0 });
      expect(page.decadeCounts).toEqual([
        { decade: 1970, count: 2 },
        { decade: 1990, count: 1 },
        { decade: 2020, count: 1 },
      ]);
    });
    it("filters to one decade while the chips keep counting the other decades", async () => {
      const page = await music.listAlbumsPage({ limit: 10, offset: 0, decade: 1970 });
      expect(page.albums.map((a) => a.title).sort()).toEqual(["Late Seventies", "Seventies"]);
      expect(page.filteredTotal).toBe(2);
      expect(page.decadeCounts.map((row) => row.decade)).toEqual([1970, 1990, 2020]);
    });
    it("counts within the search filter", async () => {
      const page = await music.listAlbumsPage({ limit: 10, offset: 0, q: "other" });
      expect(page.decadeCounts).toEqual([{ decade: 2020, count: 1 }]);
    });
    it("refuses a decade that is not a decade start", async () => {
      await expect(music.listAlbumsPage({ limit: 10, offset: 0, decade: 1975 })).rejects.toThrow();
    });
  });
