import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { beforeAll, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MusicRepository, PolicyRepository } from "@mediarr/domain";
import { mintTestCapability } from "@mediarr/effects/testing";
import { analyzeFile, RemotePathMapper } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { SoulseekMusicImport } from "./import.js";

const run = promisify(execFile);
const enabled = process.env.MEDIARR_MEDIA_TRUTH_ACCEPTANCE === "1";
const toolOptions = { timeout: 30_000, maxBuffer: 1024 * 1024 };
const sha256 = async (file: string) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");

describe.runIf(enabled)("native Music codec admission through the import journal", () => {
  beforeAll(async () => {
    await run("ffmpeg", ["-version"], toolOptions);
    await run("ffprobe", ["-version"], toolOptions);
  });

  const mediaCases = [
    { codec: "libmp3lame", observed: "mp3", extension: "wav", lossless: false },
    { codec: "pcm_mulaw", observed: "pcm_mulaw", extension: "wav", lossless: false },
    { codec: "pcm_alaw", observed: "pcm_alaw", extension: "wav", lossless: false },
    { codec: "pcm_s16le", observed: "pcm_s16le", extension: "wav", lossless: true },
    { codec: "alac", observed: "alac", extension: "m4a", lossless: true },
  ];
  it.each(
    mediaCases.flatMap((media) => [
      { ...media, requireLossless: true },
      { ...media, requireLossless: false },
    ])
  )(
    "uses actual $observed audio rather than .$extension (lossless required: $requireLossless)",
    async (media) => {
      const ctx = await createSqliteTestDb();
      const root = await mkdtemp(path.join(tmpdir(), "mediarr-native-music-codec-"));
      try {
        const downloads = path.join(root, "downloads"),
          batch = path.join(downloads, "batch");
        await mkdir(batch, { recursive: true });
        const source = path.join(batch, `01 Codec fixture.${media.extension}`);
        await run(
          "ffmpeg",
          [
            "-nostdin",
            "-v",
            "error",
            "-f",
            "lavfi",
            "-i",
            "sine=frequency=440:sample_rate=44100:duration=0.25",
            "-c:a",
            media.codec,
            source,
          ],
          toolOptions
        );
        const proof = await analyzeFile(source);
        expect(proof.audio.map((stream) => stream.codec)).toEqual([media.observed]);
        const originalHash = await sha256(source);
        const music = new MusicRepository(ctx.handle.db);
        const artist = await music.createArtist({ name: "Synthetic codec fixture" });
        const album = await music.addAlbum(artist, {
          title: "Synthetic codec album",
          tracks: [{ disc: 1, track: 1, title: "Codec fixture", durationSeconds: 1 }],
        });
        if (!media.requireLossless)
          await new PolicyRepository(ctx.handle.db).setFields(
            { scopeType: "domain", scopeId: "music" },
            { minFormatTier: "lossy" }
          );
        const importer = new SoulseekMusicImport(ctx.handle.db, {
          authorizeWrite: testWriteAuthorizer(),
          authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.native-music-codec"),
          importPolicy: { preferHardlink: false, allowReflink: false, allowMove: false },
          musicLibraryRoot: path.join(root, "library"),
          pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
        });
        const result = await importer.importAlbumTransfer({
          resourceRef: `album:${album.albumId}`,
          albumIdentityId: album.albumId,
          completedPath: "batch",
          policy: { requireLossless: media.requireLossless, preserveSource: true },
        });
        expect(await sha256(source)).toBe(originalHash);
        const admitted = media.lossless || !media.requireLossless;
        expect(result.status).toBe(admitted ? "imported" : "failed");
        if (admitted) {
          expect(result.fulfilled).toHaveLength(1);
          expect(await sha256(result.fulfilled[0]!.file)).toBe(originalHash);
          expect(result.fulfilled[0]!.trackId).toBe(album.trackIds[0]);
          expect(result.fulfilled[0]!.codec).toBe(media.observed);
          const mappings = await ctx.handle.db
            .selectFrom("track_file_mappings")
            .innerJoin("file_assets", "file_assets.id", "track_file_mappings.file_asset_id")
            .select(["track_file_mappings.track_id", "file_assets.path"])
            .execute();
          expect(mappings).toEqual([
            { track_id: album.trackIds[0], path: result.fulfilled[0]!.file },
          ]);
          const intents = await ctx.handle.db
            .selectFrom("music_import_fulfillments")
            .select(["track_id", "status", "plan_id"])
            .execute();
          expect(intents).toHaveLength(1);
          expect(intents[0]).toMatchObject({ track_id: album.trackIds[0], status: "completed" });
          expect(
            await ctx.handle.db
              .selectFrom("import_plans")
              .select("status")
              .where("id", "=", intents[0]!.plan_id)
              .executeTakeFirst()
          ).toEqual({ status: "completed" });
        } else {
          expect(result.fulfilled).toEqual([]);
          expect(result.rejected).toEqual([
            expect.objectContaining({
              file: source,
              reason:
                "actual audio streams are not proven lossless - below required lossless (container and filename are not proof)",
            }),
          ]);
          for (const table of [
            "file_assets",
            "track_file_mappings",
            "import_plans",
            "file_operations",
            "music_import_fulfillments",
          ] as const)
            expect(await ctx.handle.db.selectFrom(table).selectAll().execute()).toEqual([]);
        }
      } finally {
        await ctx.cleanup();
        if (
          path.dirname(root) !== path.resolve(tmpdir()) ||
          !path.basename(root).startsWith("mediarr-native-music-codec-")
        )
          throw new Error("Unsafe native codec fixture cleanup");
        await rm(root, { recursive: true, force: true });
      }
    }
  );
});
