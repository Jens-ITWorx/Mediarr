import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import {
  FileAssetRepository,
  IdentityRepository,
  MetadataRepository,
  MusicRepository,
} from "@mediarr/domain";
import { adoptMusicBrainz, type MusicBrainzAdoptionInput } from "./services/musicAdoption.js";
import { setArtistSortName } from "./services/musicArtistSortName.js";

function input(): MusicBrainzAdoptionInput {
  return {
    mbid: randomUUID(),
    name: "Adoption artist",
    monitored: false,
    releaseGroups: [
      {
        mbid: randomUUID(),
        title: "Soundtrack",
        albumType: "album",
        monitored: false,
        year: 2026,
        primaryType: "Album",
        secondaryTypes: ["Soundtrack", "Compilation"],
      },
    ],
  };
}

for (const dialect of await testDialects())
  describe(`MusicBrainz atomic adoption [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx?.cleanup();
    });

    it.each([" ", "Bad\u0000artist", "x".repeat(1001)])(
      "refuses invalid artist names before creating canonical identity",
      async (name) => {
        const body = { ...input(), name, releaseGroups: [] };
        await expect(adoptMusicBrainz(ctx.handle.db, body, "invalid-artist")).rejects.toMatchObject({
          statusCode: 400,
        });
        for (const table of ["media_identities", "artists", "external_aliases", "jobs"] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
      }
    );

    it.each([" ", "Bad\u0000sort", "x".repeat(1001)])(
      "refuses invalid artist sort names before creating canonical identity",
      async (sortName) => {
        const body = { ...input(), sortName };
        await expect(adoptMusicBrainz(ctx.handle.db, body, "invalid-sort-name")).rejects.toMatchObject({
          statusCode: 400,
        });
        for (const table of ["media_identities", "artists", "album_groups", "external_aliases", "jobs"] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
      }
    );

    it.each([
      { name: "  Bj\u00f6rk  ", sortName: "Bj\u00f6rk, Artist" },
      { name: "x".repeat(1000), sortName: "y".repeat(300) },
    ])("preserves valid artist display text without rewriting source spelling", async (names) => {
      const body = { ...input(), ...names };
      const result = await adoptMusicBrainz(ctx.handle.db, body, "valid-artist-text");
      expect(await ctx.handle.db.selectFrom("artists").select(["name", "sort_name"])
        .where("identity_id", "=", result.artistId).executeTakeFirstOrThrow())
        .toEqual({ name: names.name, sort_name: names.sortName });
    });

    it.each([
      { name: "Valid artist", sortName: "x".repeat(301) },
      { name: "x".repeat(301) },
      { name: "\u0130".repeat(151) },
    ])("refuses an explicit or derived sort name outside the existing editor contract", async (names) => {
      const body = { ...input(), ...names };
      await expect(adoptMusicBrainz(ctx.handle.db, body, "invalid-sort-bound")).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual([]);
    });

    it("keeps the exact Unicode-lowercase boundary editable through existing CAS", async () => {
      const body = { ...input(), name: "\u0130".repeat(150), releaseGroups: [] };
      const result = await adoptMusicBrainz(ctx.handle.db, body, "unicode-sort-boundary");
      const expectedSortName = body.name.toLowerCase();
      expect(expectedSortName).toHaveLength(300);
      expect(await ctx.handle.db.selectFrom("artists").select("sort_name")
        .where("identity_id", "=", result.artistId).executeTakeFirstOrThrow())
        .toEqual({ sort_name: expectedSortName });
      await expect(setArtistSortName(ctx.handle.db, result.artistId,
        { expectedSortName, sortName: "Reviewed sort name" }))
        .resolves.toEqual({ ok: true, sortName: "Reviewed sort name" });
    });

    it.each([" ", "Bad\u0000title", "x".repeat(1001)])(
      "refuses invalid service titles before any batch writes",
      async (title) => {
        const body = input();
        body.releaseGroups.push({ ...body.releaseGroups[0]!, mbid: randomUUID(), title });
        await expect(adoptMusicBrainz(ctx.handle.db, body, "invalid-title")).rejects.toMatchObject({
          statusCode: 400,
        });
        for (const table of ["artists", "album_groups", "album_editions", "external_aliases",
          "metadata_fields", "jobs"] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
      }
    );

    it.each(["2026", "2026-02", "2026-02-28"])(
      "retains initial Add date precision and coherent provenance for %s",
      async (date) => {
        const body = input();
        Object.assign(body.releaseGroups[0]!, { firstReleaseDate: date });
        const result = await adoptMusicBrainz(ctx.handle.db, body, "date-add");
        const albumId = result.albums[0]!.albumId;
        expect(
          await ctx.handle.db
            .selectFrom("album_groups")
            .selectAll()
            .where("identity_id", "=", albumId)
            .executeTakeFirstOrThrow()
        ).toMatchObject({
          release_year: 2026,
          first_release_date: date,
        });
        const metadata = new MetadataRepository(ctx.handle.db);
        for (const [field, value] of [
          ["year", 2026],
          ["firstReleaseDate", date],
        ] as const)
          expect(await metadata.getAlbumField(albumId, field)).toMatchObject({
            value,
            sourceProvider: "musicbrainz",
            sourceId: body.releaseGroups[0]!.mbid,
            locked: false,
          });
        const before = await ctx.handle.db.selectFrom("album_groups").selectAll().execute();
        const fields = await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute();
        Object.assign(body.releaseGroups[0]!, { year: 2000, firstReleaseDate: "2000-02-29" });
        expect((await adoptMusicBrainz(ctx.handle.db, body, "date-retry")).albums[0]!.status).toBe(
          "exists"
        );
        expect(await ctx.handle.db.selectFrom("album_groups").selectAll().execute()).toEqual(
          before
        );
        expect(await ctx.handle.db.selectFrom("metadata_fields").selectAll().execute()).toEqual(
          fields
        );
      }
    );

    it.each(["2026-02-29", "2026-13", "0000", "2026\n", "2027-01"])(
      "refuses malformed or incoherent initial date %s without any batch writes",
      async (date) => {
        const body = input();
        body.releaseGroups.push({ ...body.releaseGroups[0]!, mbid: randomUUID() });
        Object.assign(body.releaseGroups[1]!, { firstReleaseDate: date });
        await expect(adoptMusicBrainz(ctx.handle.db, body, "invalid-date")).rejects.toMatchObject({
          statusCode: 400,
        });
        for (const table of [
          "artists",
          "album_groups",
          "album_editions",
          "external_aliases",
          "metadata_fields",
          "jobs",
        ] as const)
          expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toHaveLength(0);
      }
    );

    it("derives only the known year from a precise date when year is omitted", async () => {
      const body = input();
      delete body.releaseGroups[0]!.year;
      body.releaseGroups[0]!.firstReleaseDate = "2000-02-29";
      const result = await adoptMusicBrainz(ctx.handle.db, body, "date-only");
      expect(
        await ctx.handle.db
          .selectFrom("album_groups")
          .selectAll()
          .where("identity_id", "=", result.albums[0]!.albumId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ release_year: 2000, first_release_date: "2000-02-29" });
    });

    it.each([undefined, null])(
      "does not invent date precision for unknown date %s",
      async (date) => {
        const body = input();
        if (date === undefined) delete body.releaseGroups[0]!.firstReleaseDate;
        else body.releaseGroups[0]!.firstReleaseDate = date;
        const result = await adoptMusicBrainz(ctx.handle.db, body, "unknown-date");
        const albumId = result.albums[0]!.albumId;
        expect(
          await ctx.handle.db
            .selectFrom("album_groups")
            .selectAll()
            .where("identity_id", "=", albumId)
            .executeTakeFirstOrThrow()
        ).toMatchObject({ release_year: 2026, first_release_date: null });
        expect(
          await new MetadataRepository(ctx.handle.db).getAlbumField(albumId, "firstReleaseDate")
        ).toBeNull();
      }
    );

    it("refuses explicit unknown year paired with a known date", async () => {
      const body = input();
      Object.assign(body.releaseGroups[0]!, { year: null, firstReleaseDate: "2026-02" });
      await expect(adoptMusicBrainz(ctx.handle.db, body, "incoherent-null")).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(await ctx.handle.db.selectFrom("artists").selectAll().execute()).toHaveLength(0);
    });

    it("serializes concurrent batches to one artist, album and durable enrichment intent with raw types", async () => {
      const body = input();
      const [a, b] = await Promise.all([
        adoptMusicBrainz(ctx.handle.db, body, "batch-a"),
        adoptMusicBrainz(
          ctx.handle.db,
          {
            ...body,
            mbid: body.mbid.toUpperCase(),
            releaseGroups: body.releaseGroups.map((group) => ({
              ...group,
              mbid: group.mbid.toUpperCase(),
            })),
          },
          "batch-b"
        ),
      ]);
      expect(a.artistId).toBe(b.artistId);
      expect([a.created, b.created].sort()).toEqual([false, true]);
      expect(a.albums[0]!.albumId).toBe(b.albums[0]!.albumId);
      const db = ctx.handle.db;
      expect(await db.selectFrom("artists").selectAll().execute()).toHaveLength(1);
      expect(await db.selectFrom("album_groups").selectAll().execute()).toHaveLength(1);
      expect(await db.selectFrom("album_editions").selectAll().execute()).toHaveLength(1);
      const jobs = await db
        .selectFrom("jobs")
        .selectAll()
        .where("type", "=", "music.resolve-tracks")
        .execute();
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        workload: "enrichment",
        max_attempts: 5,
        status: "queued",
        idempotency_key: `music.resolve-tracks:${a.albums[0]!.albumId}`,
      });
      expect(JSON.parse(jobs[0]!.payload)).toEqual({
        albumId: a.albums[0]!.albumId,
        releaseGroupMbid: body.releaseGroups[0]!.mbid,
      });
      const metadata = new MetadataRepository(db);
      expect(await metadata.getField(a.albums[0]!.albumId, "primaryType")).toMatchObject({
        value: "Album",
        sourceProvider: "musicbrainz",
        sourceId: body.releaseGroups[0]!.mbid,
      });
      expect(await metadata.getField(a.albums[0]!.albumId, "secondaryTypes")).toMatchObject({
        value: ["Soundtrack", "Compilation"],
      });
    });

    it("rolls back identities, aliases, editions, metadata and earlier jobs if a later intent insert fails", async () => {
      const body = input();
      body.releaseGroups[0]!.firstReleaseDate = "2026-02-28";
      body.releaseGroups.push({
        ...body.releaseGroups[0]!,
        mbid: randomUUID(),
        title: "Second group",
      });
      let inserts = 0;
      const failSecondJob: Parameters<Db["withPlugin"]>[0] = {
        transformQuery(args) {
          if (
            args.node.kind === "InsertQueryNode" &&
            JSON.stringify(args.node.into).includes('"jobs"') &&
            ++inserts === 2
          )
            throw new Error("injected second job failure");
          return args.node;
        },
        async transformResult(args) {
          return args.result;
        },
      };
      await expect(
        adoptMusicBrainz(ctx.handle.db.withPlugin(failSecondJob), body, "rollback")
      ).rejects.toThrow("injected second job failure");
      for (const table of [
        "artists",
        "album_groups",
        "album_editions",
        "external_aliases",
        "metadata_fields",
        "jobs",
      ] as const)
        expect(await ctx.handle.db.selectFrom(table).selectAll().execute(), table).toHaveLength(0);
    });

    for (const namespace of ["artist", "album"] as const)
      it(`refuses ambiguous ${namespace} aliases without extra identities`, async () => {
        const body = input();
        const music = new MusicRepository(ctx.handle.db);
        const identities = new IdentityRepository(ctx.handle.db);
        const ids = [
          await music.createArtist({ name: "Holder one" }),
          await music.createArtist({ name: "Holder two" }),
        ];
        for (const artist of ids) {
          const holder =
            namespace === "artist"
              ? artist
              : (await music.addAlbum(artist, { title: "Holder", tracks: [] })).albumId;
          await identities.setExternalAlias(holder, {
            provider: "musicbrainz",
            namespace,
            value:
              artist === ids[0]
                ? (namespace === "artist" ? body.mbid : body.releaseGroups[0]!.mbid).toUpperCase()
                : namespace === "artist"
                  ? body.mbid
                  : body.releaseGroups[0]!.mbid,
          });
        }
        const before = await ctx.handle.db.selectFrom("media_identities").selectAll().execute();
        await expect(adoptMusicBrainz(ctx.handle.db, body, "ambiguous")).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(await ctx.handle.db.selectFrom("media_identities").selectAll().execute()).toEqual(
          before
        );
        expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toHaveLength(0);
      });

    it("repairs a pre-existing trackless album's missing intent without retagging or changing monitoring", async () => {
      const body = input();
      const music = new MusicRepository(ctx.handle.db);
      const identities = new IdentityRepository(ctx.handle.db);
      const artistId = await music.createArtist({ name: "Original artist", monitored: true });
      await identities.setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: body.mbid.toUpperCase(),
      });
      const { albumId } = await music.addAlbum(artistId, {
        title: "Original album",
        albumType: "ep",
        tracks: [],
      });
      await identities.setExternalAlias(albumId, {
        provider: "musicbrainz",
        namespace: "album",
        value: body.releaseGroups[0]!.mbid.toUpperCase(),
      });
      const before = await music.getAlbum(albumId);
      const result = await adoptMusicBrainz(ctx.handle.db, body, "repair");
      expect(result).toMatchObject({
        artistId,
        created: false,
        albums: [{ albumId, status: "exists" }],
        trackJobs: 1,
      });
      expect(await music.getAlbum(albumId)).toEqual(before);
      expect(
        await new MetadataRepository(ctx.handle.db).getField(albumId, "primaryType")
      ).toBeNull();
      await adoptMusicBrainz(ctx.handle.db, body, "retry");
      expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toHaveLength(1);
      const intent = await ctx.handle.db
        .selectFrom("jobs")
        .select("payload")
        .executeTakeFirstOrThrow();
      expect(JSON.parse(intent.payload).releaseGroupMbid).toBe(body.releaseGroups[0]!.mbid);
    });

    it("preserves populated existing editions, tracks, monitoring and metadata without replacement work", async () => {
      const body = input();
      const music = new MusicRepository(ctx.handle.db);
      const identities = new IdentityRepository(ctx.handle.db);
      const artistId = await music.createArtist({ name: "Populated artist", monitored: true });
      await identities.setExternalAlias(artistId, {
        provider: "musicbrainz",
        namespace: "artist",
        value: body.mbid,
      });
      const { albumId, trackIds } = await music.addAlbum(artistId, {
        title: "Populated album",
        editionName: "Chosen edition",
        albumType: "live",
        tracks: [{ disc: 1, track: 1, title: "Curated track" }],
      });
      const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
        path: "/fixture/adoption/curated.flac",
        sizeBytes: 12345,
      });
      await ctx.handle.db
        .insertInto("track_file_mappings")
        .values({ track_id: trackIds[0]!, file_asset_id: file.id })
        .execute();
      await identities.setExternalAlias(albumId, {
        provider: "musicbrainz",
        namespace: "album",
        value: body.releaseGroups[0]!.mbid,
      });
      const metadata = new MetadataRepository(ctx.handle.db);
      await metadata.setField(albumId, "primaryType", "Curated type", { provider: "manual" });
      const album = await music.getAlbum(albumId);
      const artist = await music.getArtist(artistId);
      expect((await adoptMusicBrainz(ctx.handle.db, body, "preserve")).trackJobs).toBe(0);
      expect(await music.getAlbum(albumId)).toEqual(album);
      expect(await music.getArtist(artistId)).toEqual(artist);
      expect(await metadata.getField(albumId, "primaryType")).toMatchObject({
        value: "Curated type",
        locked: true,
      });
      expect(await ctx.handle.db.selectFrom("jobs").selectAll().execute()).toHaveLength(0);
    });
  });
