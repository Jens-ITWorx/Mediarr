import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb as createTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, MovieRepresentationRepository } from "@mediarr/domain";
import type { RegisteredRoot } from "@mediarr/workbench";
import {
  readWorkbenchTargetEvidence,
  WorkbenchTargetEvidenceError,
} from "./workbench-target-evidence.js";

describe("readWorkbenchTargetEvidence", () => {
  let ctx: TestDbContext;
  let temp: string;
  let rootPath: string;
  let root: RegisteredRoot;
  beforeAll(async () => {
    ctx = await createTestDb();
    temp = mkdtempSync(path.join(tmpdir(), "workbench-target-evidence-"));
    rootPath = path.join(temp, "movies");
    mkdirSync(rootPath);
    root = { id: "movie-root", kind: "library", domain: "movie", path: rootPath, writable: true };
  });
  afterAll(async () => {
    await ctx.cleanup();
    rmSync(temp, { recursive: true, force: true });
  });

  it("measures present empty files as valid zero-byte conflicts", async () => {
    const empty = path.join(rootPath, "empty.mkv");
    writeFileSync(empty, Buffer.alloc(0));
    const evidence = await readWorkbenchTargetEvidence(ctx.handle.db, [root], empty);
    expect(evidence).toMatchObject({
      state: "present",
      disposition: "conflict",
      target: { sizeBytes: 0 },
    });
  });

  it("reports absent only for an actually missing contained target", async () => {
    const evidence = await readWorkbenchTargetEvidence(
      ctx.handle.db,
      [root],
      path.join(rootPath, "new.mkv")
    );
    expect(evidence).toMatchObject({
      state: "absent",
      disposition: "available",
      target: { relativePath: "new.mkv", sizeBytes: null },
    });
  });

  it("rejects an escaping symlink and paths outside registered roots", async () => {
    const outsideDir = path.join(temp, "outside");
    mkdirSync(outsideDir);
    const outside = path.join(outsideDir, "outside.mkv");
    writeFileSync(outside, "not media");
    const junction = path.join(rootPath, "escape");
    symlinkSync(outsideDir, junction, "junction");
    const link = path.join(junction, "outside.mkv");
    await expect(readWorkbenchTargetEvidence(ctx.handle.db, [root], link)).rejects.toBeInstanceOf(
      WorkbenchTargetEvidenceError
    );
    await expect(
      readWorkbenchTargetEvidence(ctx.handle.db, [root], outside)
    ).rejects.toBeInstanceOf(WorkbenchTargetEvidenceError);
  });

  it("does not treat an Adult root as an allowed target", async () => {
    const adult: RegisteredRoot = { ...root, id: "adult-root", domain: "adult" };
    await expect(
      readWorkbenchTargetEvidence(ctx.handle.db, [adult], path.join(rootPath, "adult.mkv"))
    ).rejects.toBeInstanceOf(WorkbenchTargetEvidenceError);
  });

  it("returns positively matched live files for an already filled representation slot", async () => {
    const livePath = path.join(rootPath, "slot.mkv");
    writeFileSync(livePath, "real fixture bytes");
    const st = await import("node:fs/promises").then((fs) => fs.stat(livePath, { bigint: true }));
    const movies = new MovieRepository(ctx.handle.db);
    const movieId = await movies.create({ title: "Evidence Fixture", year: 2020 });
    const edition = await ctx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .where("is_default", "=", 1)
      .executeTakeFirstOrThrow();
    const representationId = await new MovieRepresentationRepository(ctx.handle.db).ensureSlot({
      editionId: edition.id,
      slotKey: "1080p",
      monitored: true,
    });
    const fileId = randomUUID();
    const now = nowIso();
    await ctx.handle.db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: livePath,
        size_bytes: Number(st.size),
        mtime: st.mtime.toISOString(),
        media_info: JSON.stringify({ video: { width: 1920 } }),
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: st.dev.toString(),
        inode: st.ino.toString(),
        link_count: Number(st.nlink),
        quick_hash: null,
        import_quality: "HD",
        post_processing_until: null,
      })
      .execute();
    await ctx.handle.db
      .insertInto("movie_representation_files")
      .values({ representation_id: representationId, file_asset_id: fileId })
      .execute();
    const evidence = await readWorkbenchTargetEvidence(
      ctx.handle.db,
      [root],
      path.join(rootPath, "proposed.mkv"),
      representationId
    );
    expect(evidence).toMatchObject({
      state: "absent",
      disposition: "conflict",
      reason: "filled-slot",
      currentFilesComplete: true,
    });
    expect(evidence.currentFiles).toEqual([
      expect.objectContaining({
        id: fileId,
        state: "present",
        sizeBytes: Number(st.size),
        importQuality: "HD",
        metadataState: "measured",
        mediaInfo: { video: { width: 1920 } },
      }),
    ]);
  });
});
