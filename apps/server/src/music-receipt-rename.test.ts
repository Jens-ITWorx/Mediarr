import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { MusicRepository } from "@mediarr/domain";
import { RemotePathMapper, statIdentity, isWithin, readMusicReceiptChain } from "@mediarr/storage";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import { captureMusicImportBinding } from "../../../packages/soulseek/src/binding.js";
import { SoulseekMusicImport, fulfillMusicImport } from "@mediarr/soulseek";
import { loadConfig } from "@mediarr/config";
import { createRuntime } from "./services/runtime.js";
import { buildApp } from "./app.js";

it.each([
  { renameCount: 1, createLibraryRoot: true },
  { renameCount: 2, createLibraryRoot: true },
  { renameCount: 8, createLibraryRoot: true },
  { renameCount: 1, createLibraryRoot: false },
  { renameCount: 1, createLibraryRoot: true, reviewedArtistName: true },
])(
  "replays receipts after $renameCount real renames with existing root=$createLibraryRoot",
  async ({ renameCount, createLibraryRoot, reviewedArtistName }) => {
    const ctx = await createSqliteTestDb();
    const dir = mkdtempSync(path.join(tmpdir(), "mediarr-music-receipt-rename-next-"));
    const root = path.join(dir, "music");
    const downloads = path.join(dir, "downloads");
    const source = path.join(downloads, "batch", "01 Verified Track.flac");
    if (createLibraryRoot) mkdirSync(root);
    mkdirSync(path.dirname(source), { recursive: true });
    const bytes = Buffer.from("fLaC synthetic receipt-chain fixture, not real media");
    writeFileSync(source, bytes);
    const loaded = loadConfig({
      MEDIARR_ENV: "test",
      MEDIARR_DATA_DIR: dir,
      MEDIARR_LOG_LEVEL: "error",
    });
    const config = { ...loaded, mediaRoots: { ...loaded.mediaRoots, music: root } };
    const db = ctx.handle.db;
    const runtime = createRuntime(db, { dataDir: dir, appConfig: config, pollMs: 20 });
    const app = await buildApp({
      config,
      dbHandle: ctx.handle,
      runtime,
      webDistDir: path.join(dir, "no-web"),
    });
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("Fixture must not contact a provider"));
    try {
      const setup = await app.inject({
        method: "POST",
        url: "/api/v1/auth/setup",
        payload: { username: "admin", password: "correct-horse-battery" },
      });
      expect(setup.statusCode, setup.body).toBe(200);
      const cookie = `mediarr_session=${setup.cookies.find((value) => value.name === "mediarr_session")!.value}`;
      const music = new MusicRepository(db);
      const artist = await music.createArtist({ name: "Receipt Artist" });
      const album = await music.addAlbum(artist, {
        title: "Receipt Album",
        tracks: [{ disc: 1, track: 1, title: "Verified Track", durationSeconds: 60 }],
      });
      const binding = await captureMusicImportBinding(db, album.albumId);
      const input = {
        resourceRef: `album:${album.albumId}`,
        albumIdentityId: album.albumId,
        transferId: randomUUID(),
        binding,
        completedPath: "batch",
        policy: { requireLossless: true, preserveSource: false },
      };
      const options = {
        musicLibraryRoot: root,
        importPolicy: { preferHardlink: false, allowReflink: false, allowMove: true },
        pathMapper: new RemotePathMapper([{ remotePrefix: downloads, localPrefix: downloads }]),
        ffprobeRunner: vi.fn(async () =>
          JSON.stringify({
            format: { format_name: "flac", duration: "60" },
            streams: [{ codec_type: "audio", codec_name: "flac", channels: 2 }],
          })
        ),
        authorizeWrite: testWriteAuthorizer(),
        authorizeMutate: () => mintTestCapability("DB_MUTATE", "test.music-receipt-rename"),
      };
      const initial = await new SoulseekMusicImport(db, options).importAlbumTransfer(input);
      expect(
        initial,
        "Real importer must finish before testing the rename dependency"
      ).toMatchObject({ status: "imported" });
      expect(initial.fulfilled).toHaveLength(1);
      expect(existsSync(source)).toBe(false);
      const originalPath = initial.fulfilled[0]!.file;
      expect(readFileSync(originalPath)).toEqual(bytes);
      const physical = await statIdentity(originalPath);
      const intent = await db
        .selectFrom("music_import_fulfillments")
        .selectAll()
        .executeTakeFirstOrThrow();
      expect(intent).toMatchObject({
        status: "completed",
        execution_token: null,
        execution_owner: null,
        execution_phase: null,
      });
      const importPlanId = intent.plan_id;
      const importEvidence = async () => ({
        intent: await db
          .selectFrom("music_import_fulfillments")
          .selectAll()
          .where("plan_id", "=", importPlanId)
          .executeTakeFirstOrThrow(),
        journal: await db
          .selectFrom("import_plans")
          .selectAll()
          .where("id", "=", importPlanId)
          .executeTakeFirstOrThrow(),
        steps: await db
          .selectFrom("file_operations")
          .selectAll()
          .where("plan_id", "=", importPlanId)
          .orderBy("step_index")
          .execute(),
        mappings: await db
          .selectFrom("track_file_mappings")
          .selectAll()
          .orderBy("track_id")
          .execute(),
        aliases: await db.selectFrom("external_aliases").selectAll().orderBy("id").execute(),
      });
      const before = await importEvidence();
      const correctName = async (name: string) => {
        const url = `/api/v1/music/artists/${artist}/name`;
        const reviewed = await app.inject({ url, headers: { cookie } });
        expect(reviewed.statusCode, reviewed.body).toBe(200);
        expect(reviewed.json().access.canEdit).toBe(true);
        const changed = await app.inject({ method: "PUT", url, headers: { cookie },
          payload: { action: "save", expectedRevision: reviewed.json().revision, name } });
        expect(changed.statusCode, changed.body).toBe(200);
        expect(changed.json()).toMatchObject({ name, field: { value: name, locked: true, sourceProvider: "manual" } });
      };
      if (reviewedArtistName) {
        await correctName("Reviewed Receipt Artist");
        expect(await importEvidence()).toEqual(before);
        expect(readFileSync(originalPath)).toEqual(bytes);
        await expect(readMusicReceiptChain(db, intent.file_asset_id!)).resolves.toMatchObject({
          originalBinding: binding,
          currentPath: originalPath,
        });
        const organization = await app.inject({
          url: `/api/v1/library/music-organize-preview?${new URLSearchParams({ resourceRef: input.resourceRef })}`,
          headers: { cookie },
        });
        expect(organization.statusCode, organization.body).toBe(200);
        expect(organization.json().rows).toHaveLength(1);
        expect(organization.json().rows[0]).toMatchObject({ currentPath: originalPath, status: "ready" });
        expect(organization.json().rows[0].proposedPath).toContain("Reviewed Receipt Artist");
        expect(await importEvidence()).toEqual(before);
        expect(readFileSync(originalPath)).toEqual(bytes);
        expect(await db.selectFrom("rename_operations").select("plan_id").execute()).toEqual([]);
      }
      await expect(readMusicReceiptChain(db, intent.file_asset_id!)).resolves.toMatchObject({
        currentPath: originalPath,
        importPlanId,
      });
      expect(JSON.parse(before.journal.plan).files[0].strategy).toBe("move");
      expect(before.journal.status).toBe("completed");
      expect(before.steps.find((step) => step.kind === "place")?.expected).toContain(
        '"targetReceipt"'
      );
      await db
        .insertInto("app_settings")
        .values({
          key: "naming.trackFile",
          value: "{Disc:0}-{Track:00} - {Title} - Reviewed",
          updated_at: nowIso(),
        })
        .onConflict((conflict) =>
          conflict.column("key").doUpdateSet({
            value: "{Disc:0}-{Track:00} - {Title} - Reviewed",
            updated_at: nowIso(),
          })
        )
        .execute();
      let finalPath = path.join(
        path.dirname(originalPath),
        "1-01 - Verified Track - Reviewed.flac"
      );
      const query = `resourceRef=${encodeURIComponent(input.resourceRef)}&fileAssetId=${intent.file_asset_id}`;
      const preview = await app.inject({
        method: "GET",
        url: `/api/v1/library/rename-preview?resourceRef=${encodeURIComponent(input.resourceRef)}`,
        headers: { cookie },
      });
      expect(preview.statusCode, preview.body).toBe(200);
      const reviewed = await app.inject({
        method: "GET",
        url: `/api/v1/library/rename-review?${query}`,
        headers: { cookie },
      });
      // These assertions prove the current entry failure is read-only, not a failed physical rename.
      expect(await importEvidence()).toEqual(before);
      expect(readFileSync(originalPath)).toEqual(bytes);
      expect(await statIdentity(originalPath)).toEqual(physical);
      expect(existsSync(finalPath)).toBe(false);
      expect(await db.selectFrom("rename_operations").select("plan_id").execute()).toEqual([]);
      expect(
        await db.selectFrom("jobs").select("id").where("type", "=", "library.rename").execute()
      ).toEqual([]);
      expect(network).not.toHaveBeenCalled();
      expect(reviewed.statusCode, `${reviewed.body}; preview=${preview.body}`).toBe(200);

      const applied = await app.inject({
        method: "POST",
        url: "/api/v1/library/rename-apply",
        headers: { cookie },
        payload: {
          resourceRef: input.resourceRef,
          fileAssetId: intent.file_asset_id,
          token: reviewed.json().token,
        },
      });
      expect(applied.statusCode, applied.body).toBe(202);
      await runtime.engine.start();
      let job = await runtime.engine.get(applied.json().jobId);
      for (let n = 0; n < 300 && !["succeeded", "failed", "cancelled"].includes(job!.status); n++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        job = await runtime.engine.get(applied.json().jobId);
      }
      expect(job?.status, job?.error ?? undefined).toBe("succeeded");
      expect(
        (
          await db
            .selectFrom("rename_operations")
            .select("status")
            .where("plan_id", "=", applied.json().planId)
            .executeTakeFirstOrThrow()
        ).status
      ).toBe("completed");
      expect(existsSync(originalPath)).toBe(false);
      expect(readFileSync(finalPath)).toEqual(bytes);
      expect(await statIdentity(finalPath)).toMatchObject({
        deviceId: physical.deviceId,
        inode: physical.inode,
        sizeBytes: physical.sizeBytes,
      });
      for (let rename = 2; rename <= renameCount; rename++) {
        const previousPath = finalPath;
        await db
          .updateTable("app_settings")
          .set({ value: `{Disc:0}-{Track:00} - {Title} - Reviewed ${rename}` })
          .where("key", "=", "naming.trackFile")
          .execute();
        const secondReview = await app.inject({
          method: "GET",
          url: `/api/v1/library/rename-review?${query}`,
          headers: { cookie },
        });
        expect(secondReview.statusCode, secondReview.body).toBe(200);
        const secondApply = await app.inject({
          method: "POST",
          url: "/api/v1/library/rename-apply",
          headers: { cookie },
          payload: {
            resourceRef: input.resourceRef,
            fileAssetId: intent.file_asset_id,
            token: secondReview.json().token,
          },
        });
        expect(secondApply.statusCode, secondApply.body).toBe(202);
        let secondJob = await runtime.engine.get(secondApply.json().jobId);
        for (
          let n = 0;
          n < 300 && !["succeeded", "failed", "cancelled"].includes(secondJob!.status);
          n++
        ) {
          await new Promise((resolve) => setTimeout(resolve, 20));
          secondJob = await runtime.engine.get(secondApply.json().jobId);
        }
        expect(secondJob?.status, secondJob?.error ?? undefined).toBe("succeeded");
        finalPath = path.join(
          path.dirname(originalPath),
          `1-01 - Verified Track - Reviewed ${rename}.flac`
        );
        expect(existsSync(previousPath)).toBe(false);
        expect(readFileSync(finalPath)).toEqual(bytes);
        expect(await importEvidence()).toEqual(before);
      }
      const lastRename = await db
        .selectFrom("rename_operations")
        .select(["plan_id", "payload"])
        .where("file_asset_id", "=", intent.file_asset_id!)
        .where("status", "=", "completed")
        .execute();
      expect(lastRename).toHaveLength(renameCount);
      const currentRename = lastRename.find(
        (row) => JSON.parse(row.payload).files[0].targetPath === finalPath
      )!;
      const stable = await db.selectFrom("import_plans").selectAll().orderBy("id").execute();
      if (reviewedArtistName) {
        await db.updateTable("app_settings").set({ value: "{Title} - Next review" })
          .where("key", "=", "naming.trackFile").execute();
        const oldReview = await app.inject({
          url: `/api/v1/library/rename-review?${query}`, headers: { cookie },
        });
        expect(oldReview.statusCode, oldReview.body).toBe(200);
        const jobsBefore = await db.selectFrom("jobs").selectAll().orderBy("id").execute();
        await correctName("Final Reviewed Receipt Artist");
        const staleApply = await app.inject({
          method: "POST", url: "/api/v1/library/rename-apply", headers: { cookie },
          payload: { resourceRef: input.resourceRef, fileAssetId: intent.file_asset_id,
            token: oldReview.json().token },
        });
        expect(staleApply.statusCode, staleApply.body).toBe(409);
        expect(await db.selectFrom("jobs").selectAll().orderBy("id").execute()).toEqual(jobsBefore);
        const freshPreview = await app.inject({
          url: `/api/v1/library/music-organize-preview?${new URLSearchParams({ resourceRef: input.resourceRef })}`,
          headers: { cookie },
        });
        expect(freshPreview.statusCode, freshPreview.body).toBe(200);
        expect(freshPreview.json().rows[0]).toMatchObject({ status: "ready", currentPath: finalPath });
        expect(freshPreview.json().rows[0].proposedPath).toContain("Final Reviewed Receipt Artist");
        await expect(fulfillMusicImport(db, importPlanId, input.transferId, album.albumId,
          root, { authorizeMutate: options.authorizeMutate }, binding)).resolves.toMatchObject({ file: finalPath });
        expect(await db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(stable);
        expect(await importEvidence()).toEqual(before);
        expect(readFileSync(finalPath)).toEqual(bytes);
      }
      if (renameCount === 8) {
        await db
          .updateTable("app_settings")
          .set({ value: "{Title} - Ninth" })
          .where("key", "=", "naming.trackFile")
          .execute();
        const heldPreview = await app.inject({
          method: "GET",
          url: `/api/v1/library/rename-preview?resourceRef=${encodeURIComponent(input.resourceRef)}`,
          headers: { cookie },
        });
        expect(heldPreview.statusCode).toBe(200);
        expect(heldPreview.json().rows[0]).toMatchObject({
          status: "needs_review",
          proposedPath: null,
        });
        const heldReview = await app.inject({
          method: "GET",
          url: `/api/v1/library/rename-review?${query}`,
          headers: { cookie },
        });
        expect(heldReview.statusCode).toBe(409);
        expect(await db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(
          stable
        );
        expect(await db.selectFrom("rename_operations").select("plan_id").execute()).toHaveLength(
          8
        );
        expect(readFileSync(finalPath)).toEqual(bytes);
      }
      await expect(
        fulfillMusicImport(
          db,
          importPlanId,
          input.transferId,
          album.albumId,
          root,
          {
            authorizeMutate: async (trx) => {
              if (trx)
                await trx
                  .updateTable("import_plans")
                  .set({ status: "failed" })
                  .where("id", "=", currentRename.plan_id)
                  .execute();
              return mintTestCapability("DB_MUTATE", "test.music-receipt-late-retirement");
            },
          },
          binding
        )
      ).rejects.toThrow();
      expect(await db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(
        stable
      );
      expect(await importEvidence()).toEqual(before);
      expect(readFileSync(finalPath)).toEqual(bytes);
      expect(await importEvidence()).toEqual(before);
      if (!createLibraryRoot) {
        const retired = `${dir}.retired`;
        let moved = false;
        let transactionGrants = 0;
        try {
          await expect(fulfillMusicImport(db, importPlanId, input.transferId, album.albumId,
            root, { authorizeMutate: async (trx) => {
              if (trx && ++transactionGrants === 2) {
                renameSync(dir, retired);
                mkdirSync(dir);
                renameSync(path.join(retired, "music"), root);
                moved = true;
              }
              return mintTestCapability("DB_MUTATE", "test.music-receipt-ancestor-drift");
            } }, binding)).rejects.toThrow();
          expect(transactionGrants).toBe(2);
        } finally {
          if (moved) {
            renameSync(root, path.join(retired, "music"));
            if (!isWithin(tmpdir(), dir) || !path.basename(dir).startsWith("mediarr-music-receipt-rename-next-"))
              throw new Error("Unsafe fixture ancestor restoration");
            rmSync(dir, { recursive: true, force: true });
            renameSync(retired, dir);
          }
        }
        expect(await importEvidence()).toEqual(before);
        expect(readFileSync(finalPath)).toEqual(bytes);
      }
      let bindingGrants = 0;
      await expect(fulfillMusicImport(db, importPlanId, input.transferId, album.albumId,
        root, { authorizeMutate: async (trx) => {
          if (trx && ++bindingGrants === 2) {
            await trx.insertInto("external_aliases").values({ id: randomUUID(), identity_id: artist,
              provider: "musicbrainz", namespace: "artist", value: randomUUID(), confidence: 1,
              verified_at: null, created_at: nowIso() }).execute();
          }
          return mintTestCapability("DB_MUTATE", "test.music-receipt-late-binding");
        } }, binding)).rejects.toThrow();
      expect(bindingGrants).toBe(2);
      expect(await importEvidence()).toEqual(before);
      const plansBeforeReplay = await db
        .selectFrom("import_plans")
        .selectAll()
        .orderBy("id")
        .execute();
      const filesBeforeReplay = await db
        .selectFrom("file_assets")
        .selectAll()
        .orderBy("id")
        .execute();
      const replayProbe = vi.fn(async (): Promise<string> => {
        throw new Error("No replay probe");
      });
      const replayWrite = vi.fn(async () => null);
      const replay = await new SoulseekMusicImport(db, {
        ...options,
        ffprobeRunner: replayProbe,
        authorizeWrite: replayWrite,
      }).importAlbumTransfer(input);
      expect(replay.fulfilled).toHaveLength(1);
      expect(replay.fulfilled[0]!.file).toBe(finalPath);
      expect(replayProbe).not.toHaveBeenCalled();
      expect(replayWrite).not.toHaveBeenCalled();
      expect(network).not.toHaveBeenCalled();
      expect(await importEvidence()).toEqual(before);
      expect(await db.selectFrom("import_plans").selectAll().orderBy("id").execute()).toEqual(
        plansBeforeReplay
      );
      expect(await db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(
        filesBeforeReplay
      );
      expect(readFileSync(finalPath)).toEqual(bytes);
      expect(await statIdentity(finalPath)).toMatchObject({
        deviceId: physical.deviceId,
        inode: physical.inode,
        sizeBytes: physical.sizeBytes,
      });
    } finally {
      network.mockRestore();
      await runtime.stop();
      await app.close();
      await ctx.cleanup();
      if (
        !isWithin(tmpdir(), dir) ||
        !path.basename(dir).startsWith("mediarr-music-receipt-rename-next-")
      )
        throw new Error("Unsafe fixture cleanup");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  // Eight real renames plus replay take a while when the machine is busy.
  120_000
);
