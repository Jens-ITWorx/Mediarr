import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, MusicRepository } from "@mediarr/domain";
import { loadDedupScan, scanMusicDuplicates } from "./services/musicDeduplication.js";

for (const dialect of await testDialects())
  describe(`music duplicate scan [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let dir: string;
    let root: string;
    beforeEach(async () => {
      ctx = await dialect.create();
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "mediarr-dedup-scan-"));
      root = path.join(dir, "music");
      await fs.mkdir(root);
    });
    afterEach(async () => {
      await ctx.cleanup();
      await fs.rm(dir, { recursive: true, force: true });
    });
    async function register(paths: string[]) {
      const music = new MusicRepository(ctx.handle.db);
      const files = new FileAssetRepository(ctx.handle.db);
      const artist = await music.createArtist({ name: "Synthetic scan artist" });
      const { trackIds } = await music.addAlbum(artist, {
        title: "Synthetic fixture tracks",
        tracks: paths.map((_, i) => ({ disc: 1, track: i + 1, title: `Track ${i}` })),
      });
      const assets: { id: string; path: string }[] = [];
      for (const [i, file] of paths.entries()) {
        const asset = await files.upsertByPath({
          path: file,
          sizeBytes: (await fs.stat(file).catch(() => null))?.size ?? 1,
        });
        await music.mapFileToTracks(asset.id, [trackIds[i]!]);
        assets.push({ id: asset.id, path: file });
      }
      return assets;
    }
    it("continues a persisted 100-file page and finds duplicate peers across pages without accepting another root", async () => {
      const paths = Array.from({ length: 102 }, (_, i) => path.join(root, `${i}.flac`));
      for (const [i, file] of paths.entries())
        await fs.writeFile(file, `unique synthetic bytes ${i}`);
      await register(paths);
      const ordered = await ctx.handle.db
        .selectFrom("file_assets")
        .select(["id", "path"])
        .orderBy("id")
        .execute();
      const content = "cross-page exact duplicate";
      await fs.writeFile(ordered[0]!.path, content);
      await fs.writeFile(ordered[101]!.path, content);
      const first = await scanMusicDuplicates(ctx.handle.db, root, null);
      expect(first).toMatchObject({ checked: 100, complete: false, nextAfter: ordered[99]!.id });
      expect(first.groups).toHaveLength(0);
      const id = randomUUID();
      const now = new Date().toISOString();
      await ctx.handle.db
        .insertInto("jobs")
        .values({
          id,
          type: "music.dedup-scan",
          status: "succeeded",
          priority: 0,
          resource_ref: root,
          payload: "{}",
          idempotency_key: null,
          attempt: 1,
          max_attempts: 1,
          backoff_base_ms: 1000,
          run_at: now,
          timeout_ms: null,
          queued_at: now,
          started_at: now,
          finished_at: now,
          lease_expires_at: null,
          heartbeat_at: null,
          worker_id: null,
          cancel_requested: 0,
          parent_job_id: null,
          progress_current: 100,
          progress_total: null,
          progress_unit: "files",
          phase: null,
          result: JSON.stringify(first),
          error: null,
          correlation_id: id,
          workload: null,
          waiting_reason: null,
          execution_generation: 1,
        })
        .execute();
      const persisted = await loadDedupScan(ctx.handle.db, id);
      await expect(
        scanMusicDuplicates(ctx.handle.db, path.join(dir, "other"), persisted)
      ).rejects.toThrow("continuation");
      const finished = await scanMusicDuplicates(ctx.handle.db, root, persisted);
      expect(finished).toMatchObject({ checked: 102, complete: true, nextAfter: null });
      expect(finished.groups).toHaveLength(1);
      expect(finished.groups[0]).toMatchObject({
        sizeBytes: Buffer.byteLength(content),
        potentialSavingsBytes: Buffer.byteLength(content),
      });
      expect(finished.groups[0]!.candidates.map((candidate) => candidate.assetId).sort()).toEqual(
        [ordered[0]!.id, ordered[101]!.id].sort()
      );
      await expect(scanMusicDuplicates(ctx.handle.db, root, finished)).rejects.toThrow(
        "continuation"
      );
    });
    it("skips missing, empty, foreign, linked and reserved files while selecting only registered tracks", async () => {
      const valid = path.join(root, "valid.flac");
      const empty = path.join(root, "empty.flac");
      const missing = path.join(root, "missing.flac");
      const foreign = path.join(dir, "outside.flac");
      const artifact = path.join(root, ".mediarr-dedup-fixture.backup");
      const linkedDir = path.join(root, "linked");
      await fs.writeFile(valid, "synthetic safe bytes");
      await fs.writeFile(empty, "");
      await fs.writeFile(foreign, "synthetic safe bytes");
      await fs.writeFile(artifact, "synthetic safe bytes");
      await fs.writeFile(path.join(root, "unregistered.flac"), "synthetic safe bytes");
      await fs.symlink(root, linkedDir, process.platform === "win32" ? "junction" : "dir");
      const linked = path.join(linkedDir, "valid.flac");
      await register([valid, empty, missing, foreign, artifact, linked]);
      const report = await scanMusicDuplicates(ctx.handle.db, root, null);
      expect(report).toMatchObject({ checked: 6, complete: true });
      expect(report.candidates.map((candidate) => candidate.path)).toEqual([valid]);
      expect(report.skipped.map((entry) => entry.path).sort()).toEqual(
        [empty, missing, foreign, artifact, linked].sort()
      );
      expect(report.skipped.find((entry) => entry.path === artifact)?.reason).toMatch(/Reserved/);
      expect(report.groups).toHaveLength(0);
      expect(await fs.readFile(foreign, "utf8")).toBe("synthetic safe bytes");
    });
    it("counts physical duplicate copies once and never treats existing hardlink aliases as savings", async () => {
      const canonical = path.join(root, "original.flac");
      const alias = path.join(root, "existing-alias.flac");
      const copy = path.join(root, "duplicate-copy.flac");
      const content = "synthetic identical bytes";
      await fs.writeFile(canonical, content);
      await fs.link(canonical, alias);
      await fs.copyFile(canonical, copy);
      await register([canonical, alias, copy]);
      const report = await scanMusicDuplicates(ctx.handle.db, root, null);
      expect(report.groups).toHaveLength(1);
      expect(report.groups[0]!.candidates).toHaveLength(3);
      expect(report.groups[0]!.potentialSavingsBytes).toBe(Buffer.byteLength(content));
      await fs.unlink(copy);
      await fs.link(canonical, copy);
      const alreadyShared = await scanMusicDuplicates(ctx.handle.db, root, null);
      expect(alreadyShared.groups[0]!.potentialSavingsBytes).toBe(0);
      expect(
        new Set(
          alreadyShared.groups[0]!.candidates.map(
            (candidate) => `${candidate.deviceId}:${candidate.inode}`
          )
        ).size
      ).toBe(1);
    });
  });
