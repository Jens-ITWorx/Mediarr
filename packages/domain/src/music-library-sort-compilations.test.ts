import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "./files.js";
import { MusicRepository, VARIOUS_ARTISTS_MBID } from "./music.js";

/** OM014 (sort by recently added) and OM016 (Various Artists as Compilations). */
for (const dialect of await testDialects())
  describe(`Music library added sort and compilations [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let music: MusicRepository;
    const ids: Record<string, string> = {};
    beforeAll(async () => {
      ctx = await dialect.create();
      const db = ctx.handle.db;
      music = new MusicRepository(db);
      const band = await music.createArtist({ name: "Band" });
      const va = await music.createArtist({ name: "Various Artists" });
      const vaByMbid = await music.createArtist({ name: "Diverse artiesten" });
      await db
        .insertInto("external_aliases")
        .values({
          id: "alias-va",
          identity_id: vaByMbid,
          provider: "musicbrainz",
          namespace: "artist",
          value: VARIOUS_ARTISTS_MBID,
          confidence: 1,
          verified_at: null,
          created_at: new Date().toISOString(),
        })
        .execute();
      ids.old = (await music.addAlbum(band, { title: "Old", tracks: [] })).albumId;
      ids.mid = (await music.addAlbum(va, { title: "Hits 1999", tracks: [] })).albumId;
      ids.recent = (await music.addAlbum(vaByMbid, { title: "Hits 2024", tracks: [] })).albumId;
      const stamps: [string, string][] = [
        [ids.old!, "2024-01-01T00:00:00.000Z"],
        [ids.mid!, "2025-01-01T00:00:00.000Z"],
        [ids.recent!, "2026-01-01T00:00:00.000Z"],
      ];
      for (const [id, at] of stamps)
        await db.updateTable("media_identities").set({ created_at: at }).where("id", "=", id).execute();
    });
    afterAll(async () => {
      await ctx?.cleanup();
    });
    it("orders albums by arrival in both directions and returns the date", async () => {
      const newest = await music.listAlbumsPage({ limit: 10, offset: 0, sort: "added", order: "desc" });
      expect(newest.albums.map((a) => a.identityId)).toEqual([ids.recent, ids.mid, ids.old]);
      expect(newest.albums[0]!.addedAt).toBe("2026-01-01T00:00:00.000Z");
      const oldest = await music.listAlbumsPage({ limit: 10, offset: 0, sort: "added", order: "asc" });
      expect(oldest.albums.map((a) => a.identityId)).toEqual([ids.old, ids.mid, ids.recent]);
    });
    it("flags Various Artists by name or MusicBrainz MBID and filters compilations", async () => {
      const artists = await music.listArtists();
      expect(Object.fromEntries(artists.map((a) => [a.name, a.variousArtists]))).toEqual({
        Band: false,
        "Various Artists": true,
        "Diverse artiesten": true,
      });
      expect(artists.every((a) => typeof a.addedAt === "string")).toBe(true);
      const compilations = await music.listAlbumsPage({ limit: 10, offset: 0, compilations: "only" });
      expect(compilations.albums.map((a) => a.title).sort()).toEqual(["Hits 1999", "Hits 2024"]);
      expect([compilations.total, compilations.filteredTotal]).toEqual([3, 2]);
    });
    it("OM010: filters and counts albums whose present files mix audio formats", async () => {
      const files = new FileAssetRepository(ctx.handle.db);
      const artist = await music.createArtist({ name: "Mixed Band" });
      const mixed = await music.addAlbum(artist, {
        title: "Mixed",
        tracks: [{ disc: 1, track: 1, title: "A" }, { disc: 1, track: 2, title: "B" }],
      });
      const pure = await music.addAlbum(artist, {
        title: "Pure",
        tracks: [{ disc: 1, track: 1, title: "A" }, { disc: 1, track: 2, title: "B" }],
      });
      const map = async (trackId: string, filePath: string) =>
        music.mapFileToTracks((await files.upsertByPath({ path: filePath, sizeBytes: 1 })).id, [trackId]);
      await map(mixed.trackIds[0]!, "/fixture/mixed/01.flac");
      await map(mixed.trackIds[1]!, "/fixture/mixed/02.mp3");
      await map(pure.trackIds[0]!, "/fixture/pure/01.flac");
      await map(pure.trackIds[1]!, "/fixture/pure/02.FLAC");
      const page = await music.listAlbumsPage({ limit: 50, offset: 0, quality: "mixed" });
      expect(page.albums.map((album) => album.identityId)).toEqual([mixed.albumId]);
      expect(page.mixedTotal).toBe(1);
    });
    it("OM011: reports the default edition's playing time and disc count, unknown stays null", async () => {
      const artist = await music.createArtist({ name: "Timed" });
      const known = await music.addAlbum(artist, {
        title: "Known",
        discCount: 2,
        tracks: [
          { disc: 1, track: 1, title: "A", durationSeconds: 200 },
          { disc: 2, track: 1, title: "B", durationSeconds: 100.4 },
        ],
      });
      const partial = await music.addAlbum(artist, {
        title: "Partial",
        tracks: [{ disc: 1, track: 1, title: "A", durationSeconds: 200 }, { disc: 1, track: 2, title: "B" }],
      });
      const empty = await music.addAlbum(artist, { title: "Empty", tracks: [] });
      const rows = new Map((await music.listAlbumsForArtist(artist)).map((a) => [a.identityId, a]));
      expect(rows.get(known.albumId)).toMatchObject({ durationSeconds: 300, discCount: 2 });
      expect(rows.get(partial.albumId)).toMatchObject({ durationSeconds: null, discCount: 1 });
      expect(rows.get(empty.albumId)?.durationSeconds).toBeNull();
      expect(await ctx.handle.db.selectFrom("tracks").select("duration_seconds")
        .where("id", "=", known.trackIds[1]!).executeTakeFirstOrThrow())
        .toEqual({ duration_seconds: 100 });
      const emptyEdition = await music.defaultEditionId(empty.albumId);
      expect(emptyEdition).toBeTruthy();
      await music.addTracks(emptyEdition!, [{ disc: 1, track: 1, title: "Resolved", durationSeconds: 100.6 }]);
      expect(await ctx.handle.db.selectFrom("tracks").select("duration_seconds")
        .where("album_edition_id", "=", emptyEdition!).executeTakeFirstOrThrow())
        .toEqual({ duration_seconds: 101 });
      expect((await music.listAlbumsForArtist(artist)).find((album) => album.identityId === empty.albumId)?.durationSeconds).toBe(101);
    });
  });
