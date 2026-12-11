import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { testDialects } from "../../database/src/testing.js";
import { MusicRepository } from "../../domain/src/music.js";
import { mintTestCapability } from "../../effects/src/testing.js";
import { captureMusicImportBinding } from "../../soulseek/src/binding.js";
import { SoulseekMusicImport } from "../../soulseek/src/import.js";
import { RemotePathMapper } from "./index.js";
import { readMusicReceiptChain } from "./music-receipt-chain.js";
import { testWriteAuthorizer } from "./testing.js";

it.each(
  (await testDialects()).flatMap((dialect) =>
    (["move", "copy", "hardlink"] as const).map((strategy) => ({ ...dialect, strategy }))
  )
)(
  "reads an actual completed $strategy import without changing its immutable evidence [$name]",
  async ({ create, strategy }) => {
    const ctx = await create();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-chain-import-"));
    const root = path.join(dir, "music");
    const downloads = path.join(dir, "downloads");
    mkdirSync(path.join(downloads, "batch"), { recursive: true });
    const bytes = Buffer.from("fLaC synthetic receipt-chain fixture");
    writeFileSync(path.join(downloads, "batch", "01 Verified Track.flac"), bytes);
    const db = ctx.handle.db;
    try {
      const repository = new MusicRepository(db);
      const artist = await repository.createArtist({ name: "Receipt Artist" });
      const album = await repository.addAlbum(artist, {
        title: "Receipt Album",
        tracks: [{ disc: 1, track: 1, title: "Verified Track", durationSeconds: 60 }],
      });
      const binding = await captureMusicImportBinding(db, album.albumId);
      const importer = new SoulseekMusicImport(db, {
        musicLibraryRoot: root,
        importPolicy: {
          preferHardlink: strategy === "hardlink",
          allowReflink: false,
          allowMove: strategy === "move",
        },
        pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
        ffprobeRunner: vi.fn(async () =>
          JSON.stringify({
            format: { format_name: "flac", duration: "60" },
            streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
          })
        ),
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-receipt-chain"),
      });
      const result = await importer.importAlbumTransfer({
        resourceRef: `album:${album.albumId}`,
        albumIdentityId: album.albumId,
        transferId: randomUUID(),
        binding,
        completedPath: "batch",
        policy: { requireLossless: true, preserveSource: strategy !== "move" },
      });
      expect(result).toMatchObject({ status: "imported" });
      const intent = await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      const journal = await db
        .selectFrom("import_plans")
        .selectAll()
        .where("id", "=", intent.plan_id)
        .executeTakeFirstOrThrow();
      const steps = await db
        .selectFrom("file_operations")
        .selectAll()
        .where("plan_id", "=", intent.plan_id)
        .orderBy("step_index")
        .execute();
      // The importer disables capability probes, so a hardlink preference conservatively copies.
      expect(JSON.parse(journal.plan).files[0].strategy).toBe(
        strategy === "hardlink" ? "copy" : strategy
      );
      const chain = await readMusicReceiptChain(db, intent.file_asset_id!);
      expect(chain).toMatchObject({
        originalBinding: binding,
        predecessorPlanId: null,
        currentPath: result.fulfilled[0]!.file,
      });
      expect(readFileSync(chain!.currentPath)).toEqual(bytes);
      expect(
        await db.selectFrom("music_import_fulfillments").selectAll().executeTakeFirstOrThrow()
      ).toEqual(intent);
      expect(
        await db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", intent.plan_id)
          .executeTakeFirstOrThrow()
      ).toEqual(journal);
      expect(
        await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", intent.plan_id)
          .orderBy("step_index")
          .execute()
      ).toEqual(steps);
    } finally {
      await ctx.cleanup();
      if (
        path.dirname(dir) !== path.resolve(tmpdir()) ||
        !path.basename(dir).startsWith("mediarr-chain-import-")
      )
        throw new Error("Unsafe test cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  }
);
