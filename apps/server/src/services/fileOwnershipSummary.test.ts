import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { fileOwnershipSummaries } from "./fileOwnershipSummary.js";

/** VI029 — the per-file ownership seal reads the Ownership Graph and fails closed. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function file(path: string, inode: string) {
  const id = (
    await new FileAssetRepository(ctx.handle.db).upsertByPath({
      path,
      sizeBytes: 10,
      mtime: "2026-10-01T00:00:00.000Z",
    })
  ).id;
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ device_id: "dev1", inode })
    .where("id", "=", id)
    .execute();
  return id;
}

async function physical(id: string, inode: string, lastSeen: string) {
  await ctx.handle.db
    .insertInto("physical_files")
    .values({
      id,
      device_id: "dev1",
      inode,
      size_bytes: 10,
      link_count: 1,
      sample_hash: null,
      first_seen_at: lastSeen,
      last_seen_at: lastSeen,
    })
    .execute();
}

async function claim(physicalId: string, kind: "library" | "torrent", ref: string, active = 1) {
  await ctx.handle.db
    .insertInto("ownership_claims")
    .values({
      id: `${physicalId}:${kind}:${ref}`,
      physical_file_id: physicalId,
      owner_kind: kind,
      owner_ref: ref,
      path: `/x/${ref}`,
      active,
      created_at: nowIso(),
      removed_at: null,
    })
    .execute();
}

it("marks a library-claimed file as managed with its last check and co-owners", async () => {
  const managed = await file("/media/movies/A.mkv", "1");
  await physical("p1", "1", "2026-11-01T10:00:00.000Z");
  await claim("p1", "library", managed);
  await claim("p1", "torrent", "hash-a");
  const result = await fileOwnershipSummaries(ctx.handle.db, [managed]);
  expect(result.get(managed)).toEqual({
    state: "managed",
    checkedAt: "2026-11-01T10:00:00.000Z",
    sharedWith: ["torrent"],
  });
});

it("marks bytes owned only by another owner as external", async () => {
  const external = await file("/media/movies/B.mkv", "2");
  await physical("p2", "2", "2026-11-02T10:00:00.000Z");
  await claim("p2", "torrent", "hash-b");
  const result = await fileOwnershipSummaries(ctx.handle.db, [external]);
  expect(result.get(external)?.state).toBe("external");
  expect(result.get(external)?.checkedAt).toBe("2026-11-02T10:00:00.000Z");
});

it("fails closed: no evidence or only inactive claims stays unknown", async () => {
  const none = await file("/media/movies/C.mkv", "3");
  const stale = await file("/media/movies/D.mkv", "4");
  await physical("p4", "4", "2026-11-02T10:00:00.000Z");
  await claim("p4", "library", stale, 0);
  const result = await fileOwnershipSummaries(ctx.handle.db, [none, stale, ""]);
  expect(result.get(none)).toEqual({ state: "unknown", checkedAt: null, sharedWith: [] });
  expect(result.get(stale)?.state).toBe("unknown");
  expect(result.has("")).toBe(false);
});
