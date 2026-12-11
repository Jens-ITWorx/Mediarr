import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  BookRepository,
  FileAssetRepository,
  IdentityRepository,
  MusicRepository,
  RootFolderRepository,
  RepresentationProfileRepository,
} from "@mediarr/domain";
import { AudiobookRepository } from "@mediarr/audiobooks";
import { ComicRepository } from "@mediarr/comics";
import { PodcastRepository, parsePodcastFeed } from "@mediarr/podcasts";
import { CreatorRepository } from "@mediarr/creator";
import { buildApp } from "../app.js";
import { createRuntime } from "./runtime.js";
import { insertRetainedMusicDiskArtifact } from "../../../../packages/domain/src/music-disk-size.fixture.js";

for (const dialect of await testDialects()) {
  describe(`Library disk totals [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let app: Awaited<ReturnType<typeof buildApp>>;
    let runtime: ReturnType<typeof createRuntime>;
    let dir: string;
    let cookie: string;
    beforeAll(async () => {
      ctx = await dialect.create();
      dir = mkdtempSync(path.join(tmpdir(), "mediarr-disk-size-"));
      runtime = createRuntime(ctx.handle.db, { dataDir: dir });
      app = await buildApp({
        config: loadConfig({
          MEDIARR_ENV: "test",
          MEDIARR_DATA_DIR: dir,
          MEDIARR_LOG_LEVEL: "error",
        }),
        dbHandle: ctx.handle,
        runtime,
        webDistDir: path.join(dir, "no-web"),
      });
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    });
    afterAll(async () => {
      await runtime?.stop();
      await app?.close();
      await ctx?.cleanup();
      if (dir) rmSync(dir, { recursive: true, force: true });
    });
    async function get(url: string) {
      const response = await app.inject({
        method: "GET",
        url: `/api/v1${url}`,
        headers: { cookie },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json();
    }
    async function asset(size: number, missing = false) {
      const file = await new FileAssetRepository(ctx.handle.db).upsertByPath({
        path: `/fixture/${randomUUID()}`,
        sizeBytes: size,
      });
      if (missing)
        await ctx.handle.db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", file.id)
          .execute();
      return file.id;
    }

    it("projects canonical artist detail totals without summing shared album bytes in Observe", async () => {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Artist total fixture" });
      const shared = await asset(40);
      const own = await asset(60);
      const first = await music.addAlbum(artist, {
        title: "First",
        tracks: [{ disc: 1, track: 1, title: "One" }],
      });
      const second = await music.addAlbum(artist, {
        title: "Second",
        tracks: [{ disc: 1, track: 1, title: "One" }],
      });
      await music.mapFileToTracks(shared, first.trackIds);
      await music.mapFileToTracks(own, first.trackIds);
      await music.mapFileToTracks(shared, second.trackIds);
      const jobs = await db.selectFrom("jobs").selectAll().execute();
      const mappings = await db.selectFrom("track_file_mappings").selectAll().execute();
      const files = await db.selectFrom("file_assets").selectAll().execute();
      await runtime.mode.setObserve(true);
      await db.updateTable("users").set({ role: "user" }).execute();
      try {
        const detail = await get(`/music/artists/${artist}`);
        expect(detail.artist.sizeBytes).toBe(100);
        expect(
          detail.albums
            .map((album: { sizeBytes: number }) => album.sizeBytes)
            .sort((a: number, b: number) => a - b)
        ).toEqual([40, 100]);
        expect(
          (await get("/music/artists")).artists.find(
            (row: { identityId: string }) => row.identityId === artist
          ).sizeBytes
        ).toBe(detail.artist.sizeBytes);
        expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
        expect(await db.selectFrom("track_file_mappings").selectAll().execute()).toEqual(mappings);
        expect(await db.selectFrom("file_assets").selectAll().execute()).toEqual(files);
        await db
          .updateTable("file_assets")
          .set({ size_bytes: -1 })
          .where("id", "=", shared)
          .execute();
        expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBeNull();
        await db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", shared)
          .execute();
        expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(60);
        await db
          .updateTable("file_assets")
          .set({ missing_since: new Date().toISOString() })
          .where("id", "=", own)
          .execute();
        expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(0);
        const emptyArtist = await music.createArtist({ name: "Empty total fixture" });
        expect((await get(`/music/artists/${emptyArtist}`)).artist.sizeBytes).toBe(0);
      } finally {
        await db.updateTable("users").set({ role: "admin" }).execute();
        await runtime.mode.setObserve(false);
      }
    });

    it("projects rendition-only bytes through library, release and globally sorted page HTTP reads", async () => {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Rendition Paging" });
      const root = await new RootFolderRepository(db).create({
        domain: "music",
        path: "/fixture/renditions",
        label: "Rendition root",
      });
      const profile = await new RepresentationProfileRepository(db).create({
        name: "Rendition paging",
        domain: "music",
        slots: [
          {
            key: "flac",
            label: "FLAC",
            qualityProfileId: null,
            rootFolderId: root,
            clientTag: null,
            required: true,
          },
        ],
      });
      const expected: { id: string; size: number | null }[] = [];
      for (const [title, bytes] of [
        ["Zulu small", 10],
        ["Alpha large", 80],
        ["Unknown", -1],
      ] as const) {
        const album = await music.addAlbum(artist, {
          title,
          tracks: [{ disc: 1, track: 1, title: "One" }],
        });
        const slot = randomUUID();
        await db
          .insertInto("music_representations")
          .values({
            id: slot,
            edition_id: album.editionId,
            slot_key: "flac",
            profile_id: profile,
            root_folder_id: root,
            audio_target: JSON.stringify({ version: 1, tier: "lossless" }),
            configuration_revision: "a".repeat(64),
            status: "prepared",
            created_at: new Date().toISOString(),
          })
          .execute();
        await db
          .insertInto("music_representation_files")
          .values({
            representation_id: slot,
            edition_id: album.editionId,
            track_id: album.trackIds[0]!,
            file_asset_id: await asset(bytes),
          })
          .execute();
        expected.push({ id: album.albumId, size: bytes < 0 ? null : bytes });
      }
      const before = await db.selectFrom("jobs").selectAll().execute();
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBeNull();
      const project = (rows: { identityId: string; sizeBytes: number | null }[]) =>
        rows.map((row) => ({ id: row.identityId, size: row.sizeBytes }));
      expect(project((await get(`/music/artists/${artist}`)).albums)).toEqual(
        expect.arrayContaining(expected)
      );
      expect(project((await get("/music/albums")).albums)).toEqual(
        expect.arrayContaining(expected)
      );
      for (const order of ["asc", "desc"] as const) {
        const ordered = order === "asc" ? expected : [expected[1]!, expected[0]!, expected[2]!];
        for (let offset = 0; offset < ordered.length; offset++) {
          const page = await get(
            `/music/albums?q=Rendition%20Paging&limit=1&offset=${offset}&sort=size&order=${order}`
          );
          expect(project(page.albums)).toEqual([ordered[offset]]);
        }
      }
      expect(
        (await get("/music/artists")).artists.find(
          (row: { identityId: string }) => row.identityId === artist
        ).sizeBytes
      ).toBeNull();
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("size_bytes", "=", -1)
        .execute();
      expect(
        (await get("/music/artists")).artists.find(
          (row: { identityId: string }) => row.identityId === artist
        ).sizeBytes
      ).toBe(90);
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(90);
      const source = await db
        .selectFrom("music_representation_files as mapping")
        .innerJoin("album_editions as edition", "edition.id", "mapping.edition_id")
        .select(["mapping.file_asset_id", "mapping.track_id"])
        .where("edition.album_group_identity_id", "=", expected[0]!.id)
        .executeTakeFirstOrThrow();
      const mappings = await db
        .selectFrom("music_representation_files")
        .selectAll()
        .orderBy("representation_id")
        .orderBy("track_id")
        .execute();
      const retained = await insertRetainedMusicDiskArtifact(db, {
        sourceFileAssetId: source.file_asset_id,
        albumId: expected[0]!.id,
        sizeBytes: 100,
      });
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(190);
      const retainedOrder = [
        { id: expected[2]!.id, size: 0 },
        { id: expected[1]!.id, size: 80 },
        { id: expected[0]!.id, size: 110 },
      ];
      for (const order of ["asc", "desc"] as const) {
        const sorted = order === "asc" ? retainedOrder : [...retainedOrder].reverse();
        for (const [offset, item] of sorted.entries()) {
          const page = await get(
            `/music/albums?q=Rendition%20Paging&limit=1&offset=${offset}&sort=size&order=${order}`
          );
          expect(project(page.albums)).toEqual([item]);
        }
      }
      await db
        .updateTable("ownership_claims")
        .set({ active: 0 })
        .where("id", "=", retained.claimId)
        .execute();
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(90);
      await db
        .updateTable("ownership_claims")
        .set({ active: 1 })
        .where("id", "=", retained.claimId)
        .execute();
      await db
        .insertInto("track_file_mappings")
        .values({ track_id: source.track_id, file_asset_id: retained.asset.id })
        .execute();
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(190);
      expect(
        await db
          .selectFrom("music_representation_files")
          .selectAll()
          .orderBy("representation_id")
          .orderBy("track_id")
          .execute()
      ).toEqual(mappings);
      expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(before);
    });

    it("deduplicates Music files across tracks/albums and sorts all albums before paging", async () => {
      const music = new MusicRepository(ctx.handle.db);
      const artist = await music.createArtist({ name: "Disk Artist" });
      const shared = await asset(40);
      const equal = await asset(40);
      const missing = await asset(999, true);
      const unknown = await asset(-1);
      const expected: { id: string; size: number | null }[] = [];
      for (const [title, files, size] of [
        ["A unknown", [unknown], null],
        ["B large", [shared, equal, missing], 80],
        ["C small", [shared], 40],
        ["D empty", [], 0],
        ["E tie", [shared], 40],
      ] as const) {
        const album = await music.addAlbum(artist, {
          title,
          tracks: [
            { disc: 1, track: 1, title: "One" },
            { disc: 1, track: 2, title: "Two" },
          ],
        });
        for (const file of files) await music.mapFileToTracks(file, album.trackIds);
        expected.push({ id: album.albumId, size });
      }
      const detailTotals = async () =>
        (await get(`/music/artists/${artist}`)).albums.map(
          (row: { identityId: string; sizeBytes?: number | null }) => ({
            id: row.identityId,
            size: row.sizeBytes,
          })
        );
      expect(
        (await detailTotals()).sort((a: { id: string }, b: { id: string }) =>
          a.id.localeCompare(b.id)
        )
      ).toEqual([...expected].sort((a, b) => a.id.localeCompare(b.id)));
      for (const order of ["asc", "desc"] as const) {
        const sorted = [...expected].sort((a, b) =>
          a.size === null
            ? 1
            : b.size === null
              ? -1
              : (order === "asc" ? a.size - b.size : b.size - a.size) || a.id.localeCompare(b.id)
        );
        const actual = [];
        for (const offset of [0, 2, 4]) {
          const page = await get(
            `/music/albums?limit=2&offset=${offset}&sort=size&order=${order}&q=Disk%20Artist`
          );
          expect(page.filteredTotal).toBe(5);
          actual.push(
            ...page.albums.map((row: { identityId: string; sizeBytes: number | null }) => ({
              id: row.identityId,
              size: row.sizeBytes,
            }))
          );
        }
        expect(actual).toEqual(sorted);
      }
      expect(
        (await get("/music/artists")).artists.find(
          (row: { identityId: string }) => row.identityId === artist
        ).sizeBytes
      ).toBeNull();
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", unknown)
        .execute();
      expect(
        (await get("/music/artists")).artists.find(
          (row: { identityId: string }) => row.identityId === artist
        ).sizeBytes
      ).toBe(80);
      expect(
        (await detailTotals()).find((row: { id: string }) => row.id === expected[0]!.id)?.size
      ).toBe(0);
      const emptyArtist = await music.createArtist({ name: "No releases" });
      expect((await get(`/music/artists/${emptyArtist}`)).albums).toEqual([]);
      expect(
        (await get("/music/albums")).albums.every(
          (row: { sizeBytes?: number | null }) => row.sizeBytes !== undefined
        )
      ).toBe(true);
    });

    it("sorts detached Music assets before pagination and retains totals after reattachment", async () => {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Retained Paging" });
      const expected: { id: string; size: number }[] = [];
      let mappedFile = "",
        mappedTracks: string[] = [];
      for (const size of [100, 300, 0]) {
        const album = await music.addAlbum(artist, {
          title: `Retained ${size}`,
          tracks: [{ disc: 1, track: 1, title: "One" }],
        });
        expected.push({ id: album.albumId, size });
        if (size) {
          const id = await asset(size);
          await db
            .insertInto("music_file_assignments")
            .values({
              file_asset_id: id,
              album_identity_id: album.albumId,
              edition_id: album.editionId,
              revision: "a".repeat(64),
              updated_at: new Date().toISOString(),
            })
            .execute();
          if (size === 300) {
            mappedFile = id;
            mappedTracks = album.trackIds;
          }
        }
      }
      const ordered = [...expected].sort((a, b) => b.size - a.size);
      const detailTotals = async () =>
        (await get(`/music/artists/${artist}`)).albums
          .map((row: { identityId: string; sizeBytes?: number | null }) => ({
            id: row.identityId,
            size: row.sizeBytes,
          }))
          .sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id));
      const expectedDetail = [...expected].sort((a, b) => a.id.localeCompare(b.id));
      expect(await detailTotals()).toEqual(expectedDetail);
      for (const offset of [0, 1, 2]) {
        const page = await get(
          `/music/albums?q=Retained%20Paging&limit=1&offset=${offset}&sort=size&order=desc`
        );
        expect(page.filteredTotal).toBe(3);
        expect(
          page.albums.map((row: { identityId: string; sizeBytes: number }) => ({
            id: row.identityId,
            size: row.sizeBytes,
          }))
        ).toEqual([ordered[offset]]);
      }
      const artistBytes = async () =>
        (await get("/music/artists")).artists.find(
          (row: { identityId: string }) => row.identityId === artist
        ).sizeBytes;
      expect(await artistBytes()).toBe(400);
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(400);
      const assignmentUrl = `/music/albums/${ordered[0]!.id}/file-assignments/${mappedFile}`;
      const reviewed = await get(assignmentUrl);
      const reattached = await app.inject({
        method: "POST",
        url: `/api/v1${assignmentUrl}`,
        headers: { cookie },
        payload: { revision: reviewed.revision, targetIds: mappedTracks },
      });
      expect(reattached.statusCode, reattached.body).toBe(200);
      expect(await artistBytes()).toBe(400);
      expect((await get(`/music/artists/${artist}`)).artist.sizeBytes).toBe(400);
      expect(
        (await get(`/music/albums?q=Retained%20Paging&limit=1&sort=size&order=desc`)).albums[0]
          .sizeBytes
      ).toBe(300);
      expect(await detailTotals()).toEqual(expectedDetail);
    });

    it("deduplicates Book works and authors and Audiobook work totals across editions", async () => {
      const books = new BookRepository(ctx.handle.db);
      const author = await books.createAuthor({ name: "Disk Author" });
      const work = await books.addWork(author, { title: "Disk Work" });
      const otherWork = await books.addWork(author, { title: "Other Work" });
      const shared = await asset(50);
      const equal = await asset(50);
      const missing = await asset(1000, true);
      for (const workId of [work, otherWork]) {
        const edition = await books.addEdition(workId, { kind: "ebook" });
        await books.attachFormatAsset(edition, shared, "epub");
        const sibling = await books.addEdition(workId, { kind: "ebook" });
        await books.attachFormatAsset(sibling, shared, "pdf");
        await books.attachFormatAsset(edition, missing, "mobi");
      }
      const extra = await books.addEdition(work, { kind: "ebook" });
      await books.attachFormatAsset(extra, equal, "epub");
      const result = (await get("/books/authors")).authors.find(
        (row: { identityId: string }) => row.identityId === author
      );
      expect(result.sizeBytes).toBe(100);
      expect(
        result.works.find((row: { identityId: string }) => row.identityId === work).sizeBytes
      ).toBe(100);
      expect(
        result.works.find((row: { identityId: string }) => row.identityId === otherWork).sizeBytes
      ).toBe(50);
      const audio = new AudiobookRepository(ctx.handle.db);
      const editions: string[] = [];
      for (const files of [
        [shared, shared, missing],
        [shared, equal],
      ]) {
        const edition = await audio.createEdition({ workIdentityId: work });
        editions.push(edition);
        const representation = await audio.createRepresentation({
          editionIdentityId: edition,
          kind: "multi-file",
          source: "acquired",
        });
        for (const [index, file] of files.entries())
          await audio.addPart({
            representationId: representation,
            part: index + 1,
            fileAssetId: file,
            status: "present",
          });
      }
      const empty = await audio.createEdition({ workIdentityId: otherWork });
      const rows = (await get("/audiobooks")).editions;
      expect(rows.find((row: { id: string }) => row.id === editions[0])).toMatchObject({
        sizeBytes: 50,
        workSizeBytes: 100,
      });
      expect(rows.find((row: { id: string }) => row.id === editions[1])).toMatchObject({
        sizeBytes: 100,
        workSizeBytes: 100,
      });
      expect(rows.find((row: { id: string }) => row.id === empty)).toMatchObject({
        sizeBytes: 0,
        workSizeBytes: 0,
      });
      await ctx.handle.db
        .updateTable("file_assets")
        .set({ size_bytes: -1 })
        .where("id", "=", equal)
        .execute();
      const unknownRows = (await get("/audiobooks")).editions;
      expect(unknownRows.find((row: { id: string }) => row.id === editions[0])).toMatchObject({
        sizeBytes: 50,
        workSizeBytes: null,
      });
      expect(unknownRows.find((row: { id: string }) => row.id === editions[1])).toMatchObject({
        sizeBytes: null,
        workSizeBytes: null,
      });
    });

    it("exposes Comic, Podcast and Creator totals from actual linked files", async () => {
      const db = ctx.handle.db;
      const comics = new ComicRepository(db);
      const series = await comics.createSeries({ title: "Disk Comics" });
      const podcasts = new PodcastRepository(db);
      const feed = parsePodcastFeed(
        "<rss><channel><title>Disk Podcast</title><item><guid>one</guid><title>One</title></item></channel></rss>"
      );
      const show = await podcasts.createShow({
        feedUrl: "https://example.test/feed",
        meta: feed.show,
      });
      const creators = new CreatorRepository(db);
      const creator = await creators.findOrCreateCreator({
        providerChannelId: "disk",
        name: "Disk Creator",
      });
      const shared = await asset(30);
      const equal = await asset(30);
      const missing = await asset(900, true);
      for (const [index, file] of [shared, shared, equal, missing].entries()) {
        const issue = await comics.upsertIssue(series, { issueIdentifier: String(index) });
        await comics.linkIssueFile(issue, file);
        const episode = await podcasts.upsertEpisode(show, {
          ...feed.episodes[0]!,
          guid: String(index),
        });
        await db
          .updateTable("podcast_episodes")
          .set({ file_asset_id: file })
          .where("identity_id", "=", episode)
          .execute();
        const media = await creators.upsertMedia({
          providerMediaId: String(index),
          creatorIdentityId: creator,
          title: "Video",
          url: `https://example.test/${index}`,
          contentKind: "video",
        });
        await db
          .updateTable("creator_media")
          .set({ file_asset_id: file })
          .where("identity_id", "=", media.id)
          .execute();
      }
      const check = async (size: number | null) => {
        expect(
          (await get("/comics/series")).series.find(
            (row: { identity_id: string }) => row.identity_id === series
          ).sizeBytes
        ).toBe(size);
        expect(
          (await get("/podcasts")).shows.find(
            (row: { identityId: string }) => row.identityId === show
          ).sizeBytes
        ).toBe(size);
        expect(
          (await get("/creators")).creators.find(
            (row: { identity_id: string }) => row.identity_id === creator
          ).sizeBytes
        ).toBe(size);
      };
      await check(60);
      await db.updateTable("file_assets").set({ size_bytes: -1 }).where("id", "=", equal).execute();
      await check(null);
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "in", [shared, equal])
        .execute();
      await check(0);
    });

    it("keeps Podcast detail and list totals unknown for unsafe assets or overflowing sums", async () => {
      const db = ctx.handle.db;
      const podcasts = new PodcastRepository(db);
      const feed = parsePodcastFeed(
        "<rss><channel><title>Unsafe Podcast</title><item><guid>one</guid><title>One</title></item></channel></rss>"
      );
      const show = await podcasts.createShow({
        feedUrl: "https://unsafe.invalid/feed",
        meta: feed.show,
      });
      const shared = await asset(10);
      const other = await asset(20);
      for (const [index, file] of [shared, shared, other].entries()) {
        const episode = await podcasts.upsertEpisode(show, {
          ...feed.episodes[0]!,
          guid: String(index),
          enclosureLength: 999999999,
        });
        await db
          .updateTable("podcast_episodes")
          .set({ file_asset_id: file })
          .where("identity_id", "=", episode)
          .execute();
      }
      const check = async (size: number | null) => {
        for (const sort of ["size-asc", "size-desc"]) {
          const detail = await get(`/podcasts/${show}?sort=${sort}&limit=1`);
          expect(detail.show.sizeBytes).toBe(size);
          expect(detail.total).toBe(3);
          expect(detail.episodes).toHaveLength(1);
          expect(detail.episodes[0]).toHaveProperty("sizeBytes");
        }
        expect(
          (await get("/podcasts")).shows.find(
            (row: { identityId: string }) => row.identityId === show
          ).sizeBytes
        ).toBe(size);
      };
      await check(30);
      for (const size of [
        Number.MAX_SAFE_INTEGER + 1,
        5e18,
        -1,
        ...(dialect.name === "sqlite" ? [0.5] : []),
      ]) {
        await db
          .updateTable("file_assets")
          .set({ size_bytes: size })
          .where("id", "in", [shared, other])
          .execute();
        await check(null);
      }
      await db
        .updateTable("file_assets")
        .set({ size_bytes: Number.MAX_SAFE_INTEGER })
        .where("id", "=", shared)
        .execute();
      await db.updateTable("file_assets").set({ size_bytes: 1 }).where("id", "=", other).execute();
      await check(null);
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", other)
        .execute();
      await check(Number.MAX_SAFE_INTEGER);
      await db
        .updateTable("file_assets")
        .set({ missing_since: new Date().toISOString() })
        .where("id", "=", shared)
        .execute();
      await check(0);
    });

    it("sorts Game totals before paging, deduplicating assets and directory paths with unknown last", async () => {
      const db = ctx.handle.db;
      await db
        .insertInto("game_platforms")
        .values({ id: "disk", name: "Disk", maker: null })
        .execute();
      const shared = await asset(20);
      const equal = await asset(20);
      const missing = await asset(999, true);
      const expected: { id: string; size: number | null; title: string }[] = [];
      const unknownFile = await asset(-1);
      for (const [title, files, directories, size] of [
        ["A unknown", [], [["/unknown", null]], null],
        [
          "B large",
          [shared, shared, equal, missing],
          [
            ["/one", 30],
            ["/one", 30],
            ["/two", 30],
          ],
          100,
        ],
        ["C small", [shared], [], 20],
        ["D empty", [], [], 0],
        ["E tie", [], [["/tie", 20]], 20],
        [
          "F mixed unknown",
          [],
          [
            ["/mixed", 10],
            ["/mixed", null],
          ],
          null,
        ],
        ["G unknown file", [shared, unknownFile], [], null],
        [
          "H conflicting directory",
          [],
          [
            ["/conflict", 10],
            ["/conflict", 20],
          ],
          null,
        ],
        ["I missing only", [missing], [], 0],
      ] as const) {
        const id = await new IdentityRepository(db).create("game");
        await db
          .insertInto("games")
          .values({ identity_id: id, title, platform_id: "disk", monitored: 0 })
          .execute();
        for (const file of files)
          await db
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: id,
              file_asset_id: file,
              directory_path: null,
              directory_size_bytes: null,
              region: null,
              revision: null,
              disc_number: null,
            })
            .execute();
        for (const [directory, bytes] of directories)
          await db
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: id,
              file_asset_id: null,
              directory_path: directory,
              directory_size_bytes: bytes,
              region: null,
              revision: null,
              disc_number: null,
            })
            .execute();
        expected.push({ id, size, title });
        const detail = await get(`/games/${id}`);
        expect(detail.game.sizeBytes, title).toBe(size);
        for (const edition of detail.editions as {
          path: string | null;
          sizeBytes: number | null;
          availability: string;
        }[]) {
          if (edition.availability === "missing") expect(edition.sizeBytes).toBe(0);
        }
        if (title === "A unknown") expect(detail.editions[0].sizeBytes).toBeNull();
        if (title === "F mixed unknown")
          expect(
            detail.editions.filter(
              (edition: { sizeBytes: number | null }) => edition.sizeBytes === null
            )
          ).toHaveLength(1);
        if (title === "G unknown file")
          expect(
            detail.editions.some(
              (edition: { sizeBytes: number | null }) => edition.sizeBytes === null
            )
          ).toBe(true);
      }
      for (const order of ["asc", "desc"]) {
        const sorted = [...expected].sort(
          (a, b) =>
            Number(a.size === null) - Number(b.size === null) ||
            (a.size === null || b.size === null
              ? 0
              : order === "asc"
                ? a.size - b.size
                : b.size - a.size) ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id)
        );
        const actual = [];
        for (const offset of [0, 2, 4, 6, 8]) {
          const page = await get(
            `/games?limit=2&offset=${offset}&platform=disk&sort=size&order=${order}`
          );
          expect(page.total).toBe(9);
          expect(
            page.games.every((row: { totalBytes?: number }) => typeof row.totalBytes === "number")
          ).toBe(true);
          actual.push(
            ...page.games.map((row: { id: string; sizeBytes: number | null; title: string }) => ({
              id: row.id,
              size: row.sizeBytes,
              title: row.title,
            }))
          );
        }
        expect(actual).toEqual(sorted);
      }
    });

    it.each([
      "hybrid",
      "missing-hybrid",
      "empty-hybrid",
      "missing-empty-hybrid",
      "empty-directory",
    ])("keeps ambiguous Game detail location sizes unknown: %s", async (scenario) => {
      const db = ctx.handle.db;
      const file = await asset(20, scenario.startsWith("missing"));
      const id = await new IdentityRepository(db).create("game");
      await db
        .insertInto("game_platforms")
        .values({ id, name: `Ambiguous ${scenario}`, maker: null })
        .execute();
      await db
        .insertInto("games")
        .values({ identity_id: id, title: scenario, platform_id: id, monitored: 0 })
        .execute();
      await db
        .insertInto("game_editions")
        .values({
          id: randomUUID(),
          game_identity_id: id,
          file_asset_id: scenario === "empty-directory" ? null : file,
          directory_path: scenario.includes("empty") ? "" : "/hybrid",
          directory_size_bytes: 30,
          region: null,
          revision: null,
          disc_number: null,
        })
        .execute();
      const detail = await get(`/games/${id}`);
      expect(detail.game.sizeBytes).toBeNull();
      expect(detail.editions).toHaveLength(1);
      expect(detail.editions[0].sizeBytes).toBeNull();
    });

    it("rejects invalid size sort parameters and retains default Game ordering", async () => {
      for (const endpoint of ["/music/albums?limit=2", "/games?limit=2"]) {
        for (const suffix of ["&sort=bytes", "&sort=size&order=sideways"]) {
          const response = await app.inject({
            method: "GET",
            url: `/api/v1${endpoint}${suffix}`,
            headers: { cookie },
          });
          expect(response.statusCode, response.body).toBe(400);
        }
      }
      const games = (await get("/games?platform=disk")).games;
      expect(games.map((row: { title: string }) => row.title)).toEqual(
        [...games].map((row: { title: string }) => row.title).sort()
      );
    });

    it("returns unknown for overlapping Game locations instead of adding their bytes twice", async () => {
      const db = ctx.handle.db;
      await db
        .insertInto("game_platforms")
        .values({ id: "overlap", name: "Overlap", maker: null })
        .execute();
      const cases = [
        {
          title: "same edition",
          directories: ["/games/same"],
          file: "/games/same/data.bin",
          sameEdition: true,
          size: null,
        },
        {
          title: "mixed edition outside",
          directories: ["/games/mixed"],
          file: "/elsewhere/data.bin",
          sameEdition: true,
          size: null,
        },
        {
          title: "file inside directory",
          directories: ["/games/inside"],
          file: "/games/inside/data.bin",
          size: null,
        },
        {
          title: "file equals directory",
          directories: ["/games/equal"],
          file: "/games/equal",
          size: null,
        },
        {
          title: "nested directories",
          directories: ["/games/nested", "/games/nested/disc"],
          size: null,
        },
        {
          title: "trailing separators",
          directories: ["/games/trailing/", "/games/trailing/disc/"],
          size: null,
        },
        {
          title: "windows paths",
          directories: ["C:\\Games\\Windows"],
          file: "c:/games/windows/data.bin",
          size: null,
        },
        {
          title: "wildcard characters",
          directories: ["/games/100%_"],
          file: "/games/100%_/data.bin",
          size: null,
        },
        {
          title: "prefix siblings",
          directories: ["/games/sibling", "/games/sibling-two"],
          file: "/games/sibling-three/data.bin",
          size: 120,
        },
        {
          title: "missing overlapping file",
          directories: ["/games/missing"],
          file: "/games/missing/data.bin",
          missing: true,
          size: 50,
        },
        { title: "root overlap", directories: ["/"], file: "/games/root/data.bin", size: null },
        { title: "dot segments", directories: ["/games/dot/disc/..", "/games/dot"], size: null },
      ];
      const expected: { id: string; size: number | null; title: string }[] = [];
      for (const fixture of cases) {
        const id = await new IdentityRepository(db).create("game");
        await db
          .insertInto("games")
          .values({ identity_id: id, title: fixture.title, platform_id: "overlap", monitored: 0 })
          .execute();
        const file = fixture.file
          ? await new FileAssetRepository(db).upsertByPath({ path: fixture.file, sizeBytes: 20 })
          : null;
        if (file && fixture.missing)
          await db
            .updateTable("file_assets")
            .set({ missing_since: new Date().toISOString() })
            .where("id", "=", file.id)
            .execute();
        for (const directory of fixture.directories) {
          await db
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: id,
              directory_path: directory,
              directory_size_bytes: 50,
              file_asset_id: fixture.sameEdition ? file!.id : null,
              region: null,
              revision: null,
              disc_number: null,
            })
            .execute();
        }
        if (file && !fixture.sameEdition)
          await db
            .insertInto("game_editions")
            .values({
              id: randomUUID(),
              game_identity_id: id,
              directory_path: null,
              directory_size_bytes: null,
              file_asset_id: file.id,
              region: null,
              revision: null,
              disc_number: null,
            })
            .execute();
        const row = (
          await get(`/games?platform=overlap&query=${encodeURIComponent(fixture.title)}`)
        ).games.find((game: { id: string }) => game.id === id);
        expect.soft(row.sizeBytes, fixture.title).toBe(fixture.size);
        expected.push({ id, size: fixture.size, title: fixture.title });
      }
      for (const order of ["asc", "desc"]) {
        const sorted = [...expected].sort(
          (a, b) =>
            Number(a.size === null) - Number(b.size === null) ||
            (a.size === null || b.size === null
              ? 0
              : order === "asc"
                ? a.size - b.size
                : b.size - a.size) ||
            a.title.localeCompare(b.title) ||
            a.id.localeCompare(b.id)
        );
        const actual = [];
        for (let offset = 0; offset < cases.length; offset += 3) {
          const page = await get(
            `/games?platform=overlap&sort=size&order=${order}&limit=3&offset=${offset}`
          );
          actual.push(...page.games.map((game: { id: string }) => game.id));
        }
        expect(actual).toEqual(sorted.map((row) => row.id));
      }
    });
  });
}
