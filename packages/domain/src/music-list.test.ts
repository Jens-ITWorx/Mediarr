import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { MusicRepository } from "./music.js";
import { FileAssetRepository } from "./files.js";
import { randomUUID } from "node:crypto";

/**
 * The Artists/Albums library views join across artists ↔ album_groups and, for artists, aggregate an
 * album COUNT with a GROUP BY. Aggregates + joins are exactly where SQLite and PostgreSQL drift, so
 * this runs on both dialects.
 */
for (const dialect of await testDialects()) {
  describe(`music library lists [${dialect.name}]`, () => {
    it("separates physical default-edition presence from legacy mappings across editions", async () => {
      const ctx = await dialect.create();
      try {
        const music = new MusicRepository(ctx.handle.db);
        const files = new FileAssetRepository(ctx.handle.db);
        const artist = await music.createArtist({ name: "Presence fixture" });
        const album = await music.addAlbum(artist, { title: "Default", tracks: [
          { disc: 1, track: 1, title: "One" }, { disc: 1, track: 2, title: "Two" },
        ] });
        const empty = await music.addAlbum(artist, { title: "Unknown tracks", tracks: [] });
        const alternate = randomUUID();
        await ctx.handle.db.insertInto("album_editions").values({ id: alternate, album_group_identity_id: album.albumId, name: "Alternate", is_default: 0, disc_count: 1, external_release_id: null }).execute();
        await music.addTracks(alternate, [{ disc: 1, track: 1, title: "Alternate track" }]);
        const alternateTrack = await ctx.handle.db.selectFrom("tracks").select("id").where("album_edition_id", "=", alternate).executeTakeFirstOrThrow();
        const altFile = await files.upsertByPath({ path: "/fixture/alternate.flac", sizeBytes: 10 });
        await music.mapFileToTracks(altFile.id, [alternateTrack.id]);
        const read = async () => (await music.listAlbumsForArtist(artist)).find(item => item.identityId === album.albumId);
        expect(await read()).toMatchObject({ trackCount: 3, fileCount: 1, defaultTrackCount: 2, presentDefaultTrackCount: 0 });
        const shared = await files.upsertByPath({ path: "/fixture/default.flac", sizeBytes: 10 });
        await music.mapFileToTracks(shared.id, album.trackIds);
        const duplicate = await files.upsertByPath({ path: "/fixture/duplicate.flac", sizeBytes: 10 });
        await music.mapFileToTracks(duplicate.id, [album.trackIds[0]!]);
        expect(await read()).toMatchObject({ trackCount: 3, fileCount: 3, defaultTrackCount: 2, presentDefaultTrackCount: 2 });
        await ctx.handle.db.updateTable("file_assets").set({ missing_since: "2026-11-07T00:00:00Z" }).where("id", "in", [shared.id, duplicate.id]).execute();
        expect(await read()).toMatchObject({ fileCount: 3, defaultTrackCount: 2, presentDefaultTrackCount: 0 });
        expect((await music.listAlbumsForArtist(artist)).find(item => item.identityId === empty.albumId)).toMatchObject({ defaultTrackCount: 0, presentDefaultTrackCount: 0 });
      } finally {
        await ctx.cleanup();
      }
    });
    it("projects canonical date precision without inventing or trusting invalid dates", async () => {
      const ctx = await dialect.create();
      try {
        const music = new MusicRepository(ctx.handle.db);
        const artist = await music.createArtist({ name: "Date fixture" });
        const dates = [
          null,
          "2001",
          "2001-02",
          "2001-02-28",
          "2001-02-29",
          "2002",
          "x".repeat(8192),
        ];
        const ids: string[] = [];
        for (const [index, date] of dates.entries()) {
          const album = await music.addAlbum(artist, {
            title: `Date ${index}`,
            releaseYear: 2001,
            tracks: [],
          });
          ids.push(album.albumId);
          await ctx.handle.db
            .updateTable("album_groups")
            .set({ first_release_date: date })
            .where("identity_id", "=", album.albumId)
            .execute();
        }
        const detail = await music.listAlbumsForArtist(artist);
        expect(
          ids.map((id) => detail.find((album) => album.identityId === id)?.firstReleaseDate)
        ).toEqual([null, "2001", "2001-02", "2001-02-28", null, null, null]);
        expect(detail.every((album) => album.releaseYear === 2001)).toBe(true);
      } finally {
        await ctx.cleanup();
      }
    });
    it("lists artists with a live album count and albums with their artist name", async () => {
      const ctx = await dialect.create();
      try {
        const music = new MusicRepository(ctx.handle.db);
        const artistA = await music.createArtist({ name: "Boards of Canada" });
        await music.createArtist({ name: "Aphex Twin", monitored: false });
        const tracks = [{ disc: 1, track: 1, title: "Track 1" }];
        await music.addAlbum(artistA, {
          title: "Music Has the Right to Children",
          releaseYear: 1998,
          albumType: "album",
          tracks,
        });
        await music.addAlbum(artistA, {
          title: "Geogaddi",
          releaseYear: 2002,
          albumType: "album",
          tracks,
        });

        const artists = await music.listArtists();
        const boc = artists.find((a) => a.name === "Boards of Canada")!;
        const aphex = artists.find((a) => a.name === "Aphex Twin")!;
        expect(boc.albumCount).toBe(2);
        expect(boc.monitored).toBe(true);
        expect(aphex.albumCount).toBe(0); // an artist with no albums still appears (left join)
        expect(aphex.monitored).toBe(false);

        const albums = await music.listAlbums();
        expect(albums).toHaveLength(2);
        expect(albums.every((a) => a.artistName === "Boards of Canada")).toBe(true);
        expect(albums.map((a) => a.title).sort()).toEqual([
          "Geogaddi",
          "Music Has the Right to Children",
        ]);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
