import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { testWriteAuthorizer } from "@mediarr/storage/testing";
import type { RegisteredRoot } from "@mediarr/workbench";
import { applyImportRevert, ImportRevertError, previewImportRevert } from "./importRevert.js";

/** OP098: undo a moved video import by moving the file back to where it came from. */
let ctx: TestDbContext;
let tmp: string;
let library: string;
let downloads: string;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-import-revert-"));
  library = path.join(tmp, "Films");
  downloads = path.join(tmp, "Downloading");
  mkdirSync(path.join(library, "Example (2024)"), { recursive: true });
  mkdirSync(path.join(downloads, "Example.2024.1080p"), { recursive: true });
});
afterEach(async () => {
  await ctx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const roots = (writable: boolean): RegisteredRoot[] => [
  { id: "library:movie", kind: "library", domain: "movie", path: library, writable: true },
  { id: "downloads", kind: "downloads", path: downloads, writable },
];

/** A file that an earlier completed import plan moved (same device) from downloads into the library. */
async function importedByMove(strategy: "move" | "hardlink" = "move") {
  const db = ctx.handle.db;
  const source = path.join(downloads, "Example.2024.1080p", "example.mkv");
  const target = path.join(library, "Example (2024)", "Example (2024).mkv");
  writeFileSync(target, "movie bytes");
  const stat = statSync(target, { bigint: true });
  const now = new Date().toISOString();
  const assetId = randomUUID();
  await db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: target,
      size_bytes: Number(stat.size),
      mtime: now,
      media_info: null,
      discovered_at: now,
      verified_at: now,
      missing_since: null,
      created_at: now,
      updated_at: now,
      device_id: String(stat.dev),
      inode: String(stat.ino),
      link_count: 1,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    } as never)
    .execute();
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: "Example", year: 2024, monitored: true });
  const edition = await db.selectFrom("movie_editions").select("id").where("movie_identity_id", "=", movieId).executeTakeFirstOrThrow();
  await movies.attachFile(edition.id, assetId);
  const planId = `plan-${randomUUID()}`;
  await db
    .insertInto("import_plans")
    .values({
      id: planId,
      status: "completed",
      plan: JSON.stringify({ id: planId, files: [{ sourcePath: source, targetPath: target, strategy, crossDevice: false }] }),
      correlation_id: "import",
      created_at: now,
      updated_at: now,
      completed_at: now,
      error: null,
      op_count: 2,
    } as never)
    .execute();
  await db
    .insertInto("file_operations")
    .values({
      id: randomUUID(),
      plan_id: planId,
      step_index: 1,
      kind: strategy === "move" ? "place" : "hardlink",
      source_path: source,
      target_path: target,
      expected: "{}",
      state: "done",
      attempt: 1,
      started_at: now,
      finished_at: now,
      error: null,
    } as never)
    .execute();
  return { assetId, source, target, movieId };
}

describe("OP098 import revert", () => {
  it("refuses while the download folder is read-only and when the import was not a move", async () => {
    const moved = await importedByMove();
    expect(await previewImportRevert(ctx.handle.db, roots(false), moved.assetId)).toMatchObject({
      possible: false,
      refusal: "download_root_read_only",
      to: moved.source,
    });
    writeFileSync(moved.source, "occupied");
    expect((await previewImportRevert(ctx.handle.db, roots(true), moved.assetId)).refusal).toBe("original_occupied");
  });

  it("refuses a hardlink import: there is nothing to move back", async () => {
    const linked = await importedByMove("hardlink");
    expect((await previewImportRevert(ctx.handle.db, roots(true), linked.assetId)).refusal).toBe("no_move_import");
  });

  it("moves the same file back, detaches it and makes the title wanted again", async () => {
    const db = ctx.handle.db;
    const moved = await importedByMove();
    const inode = statSync(moved.target).ino;
    const preview = await previewImportRevert(db, roots(true), moved.assetId);
    expect(preview).toMatchObject({ possible: true, from: moved.target, to: moved.source });
    const events: string[] = [];
    const base = {
      db,
      roots: roots(true),
      authorizeWrite: testWriteAuthorizer(),
      appendEvent: async (type: string) => {
        events.push(type);
      },
      fileAssetId: moved.assetId,
      actorId: "admin",
      correlationId: "revert-test",
    };
    await expect(applyImportRevert({ ...base, token: "0".repeat(64) })).rejects.toBeInstanceOf(ImportRevertError);
    await expect(applyImportRevert({ ...base, authorizeWrite: async () => null, token: preview.token! })).rejects.toMatchObject({ code: "denied" });
    expect(existsSync(moved.target)).toBe(true);

    await applyImportRevert({ ...base, token: preview.token! });
    expect(existsSync(moved.target)).toBe(false);
    expect(statSync(moved.source).ino).toBe(inode);
    expect(await db.selectFrom("movie_edition_files").select("file_asset_id").where("file_asset_id", "=", moved.assetId).execute()).toEqual([]);
    const asset = await db.selectFrom("file_assets").select("missing_since").where("id", "=", moved.assetId).executeTakeFirstOrThrow();
    expect(asset.missing_since).not.toBeNull();
    expect(events).toEqual(["import.reverted"]);
    // a second revert finds nothing to undo
    expect((await previewImportRevert(db, roots(true), moved.assetId)).refusal).toBe("asset_missing");
  });
});
