import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import {
  MusicRepository,
  RepresentationProfileRepository,
  RootFolderRepository,
  withMusicRepresentationWrite,
} from "@mediarr/domain";
import { captureMusicRenditionDesiredMaterial } from "./musicRenditionDesiredMaterial.js";

describe.each(await testDialects())(
  "Music rendition material evidence [$name]",
  ({ name, create }) => {
    let ctx: TestDbContext;
    let db: Db;
    let target: { albumIdentityId: string; editionId: string; representationId: string };
    let trackIds: string[];

    async function fixture(trackCount = 2) {
      ctx = await create();
      db = ctx.handle.db;
      const music = new MusicRepository(db);
      const artistId = await music.createArtist({ name: `Material ${name}` });
      const album = await music.addAlbum(artistId, {
        title: `Material album ${name}`,
        tracks: Array.from({ length: trackCount }, (_, index) => ({
          disc: 1,
          track: index + 1,
          title: index === 0 ? "One" : index === 1 ? "Two" : `Track ${index + 1}`,
          durationSeconds: 60 + index * 10,
        })),
      });
      target = {
        albumIdentityId: album.albumId,
        editionId: album.editionId,
        representationId: randomUUID(),
      };
      trackIds = await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", target.editionId)
        .orderBy("track_number")
        .execute()
        .then((rows) => rows.map((row) => row.id));
      const root = await new RootFolderRepository(db).create({
        domain: "music",
        path: `/synthetic/material-${name}`,
        label: "Material",
      });
      const goal = { version: 1 as const, tier: "lossless" as const, codec: "flac" };
      const profileId = await new RepresentationProfileRepository(db).create({
        domain: "music",
        name: `Material profile ${name}`,
        slots: [
          {
            key: "flac",
            label: "FLAC",
            qualityProfileId: null,
            rootFolderId: root,
            clientTag: "music-flac",
            required: true,
            audioTarget: goal,
          },
        ],
      });
      await db
        .insertInto("music_representations")
        .values({
          id: target.representationId,
          edition_id: target.editionId,
          profile_id: profileId,
          root_folder_id: root,
          slot_key: "flac",
          audio_target: JSON.stringify(goal),
          configuration_revision: "a".repeat(64),
          status: "prepared",
          created_at: new Date().toISOString(),
        })
        .execute();
    }

    async function addAsset(trackId: string, options: { missing?: boolean; path?: string } = {}) {
      const id = randomUUID();
      const now = new Date().toISOString();
      await db
        .insertInto("file_assets")
        .values({
          id,
          path: options.path ?? `/synthetic/${id}.flac`,
          size_bytes: 1234,
          mtime: null,
          media_info: JSON.stringify({ codec: "flac" }),
          discovered_at: now,
          verified_at: now,
          missing_since: options.missing ? now : null,
          created_at: now,
          updated_at: now,
          device_id: null,
          inode: null,
          link_count: null,
          quick_hash: "f".repeat(64),
          import_quality: null,
          import_revision: null,
          post_processing_until: null,
        })
        .execute();
      await db
        .insertInto("music_representation_files")
        .values({
          representation_id: target.representationId,
          edition_id: target.editionId,
          track_id: trackId,
          file_asset_id: id,
        })
        .execute();
      return id;
    }

    afterEach(async () => ctx?.cleanup());

    it("allows zero and partial valid mappings to settle without claiming unmapped tracks are missing", async () => {
      await fixture();
      expect(await captureMusicRenditionDesiredMaterial(db, target)).toMatchObject({
        counts: { tracks: 2, mappings: 0, unmapped: 2, registeredMissing: 0 },
        settled: true,
        blockers: [],
      });
      await addAsset(trackIds[0]!);
      expect(await captureMusicRenditionDesiredMaterial(db, target)).toMatchObject({
        counts: { tracks: 2, mappings: 1, unmapped: 1, registeredMissing: 0 },
        settled: true,
        blockers: [],
      });
    });
    it("rejects unsafe catalogue cells before legacy material binding hydration", async () => {
      await fixture();
      await db
        .updateTable("tracks")
        .set({ title: "x".repeat(2_000_000) })
        .execute();
      let hydrated = false;
      const guarded = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (
            result.rows.some(
              (row) =>
                row &&
                typeof row === "object" &&
                "title" in row &&
                typeof row.title === "string" &&
                Buffer.byteLength(row.title) > 8192
            )
          )
            hydrated = true;
          return result;
        },
      });
      await expect(captureMusicRenditionDesiredMaterial(guarded, target)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(hydrated).toBe(false);
    });

    it("keeps a registered missing asset occupied and blocks settled", async () => {
      await fixture();
      await addAsset(trackIds[0]!, { missing: true });
      expect(await captureMusicRenditionDesiredMaterial(db, target)).toMatchObject({
        counts: { tracks: 2, mappings: 1, unmapped: 1, registeredMissing: 1 },
        settled: false,
        blockers: ["registered-missing-material"],
      });
    });

    it("changes revision when same-count registered file identity changes", async () => {
      await fixture();
      const firstId = await addAsset(trackIds[0]!);
      const before = await captureMusicRenditionDesiredMaterial(db, target);
      await db
        .deleteFrom("music_representation_files")
        .where("representation_id", "=", target.representationId)
        .execute();
      await db.deleteFrom("file_assets").where("id", "=", firstId).execute();
      await addAsset(trackIds[0]!);
      const after = await captureMusicRenditionDesiredMaterial(db, target);
      expect(after.counts).toEqual(before.counts);
      expect(after.revision).not.toBe(before.revision);
    });

    it.each(["path", "quick_hash", "media_info", "size_bytes"] as const)(
      "fingerprints same-count %s changes without exposing private facts",
      async (column) => {
        await fixture();
        const id = await addAsset(trackIds[0]!);
        const before = await captureMusicRenditionDesiredMaterial(db, target);
        const values = {
          path: "/synthetic/changed-private-name.flac",
          quick_hash: "e".repeat(64),
          media_info: JSON.stringify({ codec: "alac" }),
          size_bytes: 4321,
        };
        await db
          .updateTable("file_assets")
          .set({ [column]: values[column] })
          .where("id", "=", id)
          .execute();
        const after = await captureMusicRenditionDesiredMaterial(db, target);
        expect(after.counts).toEqual(before.counts);
        expect(after.revision).not.toBe(before.revision);
        expect(JSON.stringify(after)).not.toContain("private-name");
        expect(JSON.stringify(after)).not.toContain("quick_hash");
      }
    );

    it("rejects aggregate material above 1MiB before hydrating asset facts", async () => {
      await fixture(6);
      const tracks = await db
        .selectFrom("tracks")
        .select("id")
        .where("album_edition_id", "=", target.editionId)
        .execute();
      for (const track of tracks) await addAsset(track.id);
      await db
        .updateTable("file_assets")
        .set({ media_info: "x".repeat(200_000) })
        .execute();
      let hydrated = false;
      const guarded = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (result.rows.some((row) => row && typeof row === "object" && "mediaInfo" in row))
            hydrated = true;
          return result;
        },
      });
      await expect(captureMusicRenditionDesiredMaterial(guarded, target)).rejects.toMatchObject({
        statusCode: 409,
      });
      expect(hydrated).toBe(false);
    });

    it("rejects malformed targets and foreign editions", async () => {
      await fixture();
      await expect(
        captureMusicRenditionDesiredMaterial(db, { ...target, extra: true } as never)
      ).rejects.toMatchObject({ statusCode: 400 });
      const otherArtist = await new MusicRepository(db).createArtist({ name: `Foreign ${name}` });
      const other = await new MusicRepository(db).addAlbum(otherArtist, {
        title: `Foreign album ${name}`,
        tracks: [{ disc: 1, track: 1, title: "Foreign" }],
      });
      await expect(
        captureMusicRenditionDesiredMaterial(db, { ...target, editionId: other.editionId })
      ).rejects.toMatchObject({ statusCode: 409 });
    });

    it("rejects BLOB text and oversized text in SQL preflight", async () => {
      await fixture();
      const fileId = await addAsset(trackIds[0]!);
      if (name === "sqlite") {
        await sql`update file_assets set path = cast('binary' as blob) where id = ${fileId}`.execute(
          db
        );
        await expect(captureMusicRenditionDesiredMaterial(db, target)).rejects.toMatchObject({
          statusCode: 409,
        });
      }
      await sql`update file_assets set path = ${"x".repeat(8193)} where id = ${fileId}`.execute(db);
      await expect(captureMusicRenditionDesiredMaterial(db, target)).rejects.toMatchObject({
        statusCode: 409,
      });
    });

    it("accepts an exact borrowed write admission and rejects borrowed read committed", async () => {
      await fixture();
      const scope = {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
      };
      await withMusicRepresentationWrite(db, scope, async (admitted) => {
        await expect(captureMusicRenditionDesiredMaterial(admitted, target)).resolves.toMatchObject(
          {
            target,
            settled: true,
          }
        );
      });
      const runReadCommitted = async (borrowed: Db) =>
        await expect(captureMusicRenditionDesiredMaterial(borrowed, target)).rejects.toMatchObject({
          statusCode: 409,
        });
      if (name === "postgres")
        await db.transaction().setIsolationLevel("read committed").execute(runReadCommitted);
    });

    it("holds an externally post-processing asset instead of calling material settled", async () => {
      await fixture();
      const fileId = await addAsset(trackIds[0]!);
      await db
        .updateTable("file_assets")
        .set({ post_processing_until: "2026-10-20T00:00:00.000Z" })
        .where("id", "=", fileId)
        .execute();
      expect(await captureMusicRenditionDesiredMaterial(db, target)).toMatchObject({
        settled: false,
        blockers: ["post-processing-material"],
      });
    });

    if (name === "sqlite")
      it("rejects numeric BLOB cells before hydrating asset evidence", async () => {
        await fixture();
        const fileId = await addAsset(trackIds[0]!);
        await sql`update file_assets set size_bytes = cast('not-a-size' as blob) where id = ${fileId}`.execute(
          db
        );
        let hydrated = false;
        const guarded = db.withPlugin({
          transformQuery: ({ node }) => node,
          transformResult: async ({ result }) => {
            if (result.rows.some((row) => row && typeof row === "object" && "sizeBytes" in row))
              hydrated = true;
            return result;
          },
        });
        await expect(captureMusicRenditionDesiredMaterial(guarded, target)).rejects.toMatchObject({
          statusCode: 409,
        });
        expect(hydrated).toBe(false);
      });

    it("guards admitted RC asset projection against growth after preflight", async () => {
      await fixture();
      const fileId = await addAsset(trackIds[0]!);
      const before = await db
        .selectFrom("file_assets")
        .selectAll()
        .where("id", "=", fileId)
        .executeTakeFirstOrThrow();
      let current: Db | undefined,
        changed = false,
        hydratedBytes = 0;
      const guarded = db.withPlugin({
        transformQuery: ({ node }) => node,
        transformResult: async ({ result }) => {
          if (
            current &&
            !changed &&
            result.rows.some(
              (row) =>
                row && typeof row === "object" && "mappingCount" in row && "invalidCells" in row
            )
          ) {
            changed = true;
            await current
              .updateTable("file_assets")
              .set({ media_info: "x".repeat(300_000) })
              .where("id", "=", fileId)
              .execute();
          }
          for (const row of result.rows)
            if (
              row &&
              typeof row === "object" &&
              "mediaInfo" in row &&
              typeof row.mediaInfo === "string"
            )
              hydratedBytes += Buffer.byteLength(row.mediaInfo);
          return result;
        },
      });
      await expect(
        withMusicRepresentationWrite(
          guarded,
          {
            albumId: target.albumIdentityId,
            editionId: target.editionId,
            representationId: target.representationId,
          },
          async (trx) => {
            current = trx;
            return captureMusicRenditionDesiredMaterial(trx, target);
          }
        )
      ).rejects.toMatchObject({ statusCode: 409 });
      expect(changed).toBe(true);
      expect(hydratedBytes).toBe(0);
      expect(
        await db
          .selectFrom("file_assets")
          .selectAll()
          .where("id", "=", fileId)
          .executeTakeFirstOrThrow()
      ).toEqual(before);
    });
    if (name === "postgres")
      it("supports a borrowed repeatable-read transaction", async () => {
        await fixture();
        const transaction = db.transaction().setIsolationLevel("repeatable read");
        await transaction.execute(async (borrowed) => {
          await expect(
            captureMusicRenditionDesiredMaterial(borrowed, target)
          ).resolves.toMatchObject({
            settled: true,
          });
        });
      });
  }
);
