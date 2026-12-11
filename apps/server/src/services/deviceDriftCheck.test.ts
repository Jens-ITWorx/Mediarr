import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { statIdentity } from "@mediarr/storage";
import { libraryDeviceDrifted } from "./deviceDriftCheck.js";

let dir: string;
let ctx: TestDbContext;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-device-drift-"));
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

async function register(name: string, override: { device_id?: string; inode?: string } = {}) {
  const file = path.join(dir, name);
  await writeFile(file, name);
  const live = await statIdentity(file);
  const now = new Date().toISOString();
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      id: randomUUID(),
      path: file,
      size_bytes: live.sizeBytes,
      mtime: live.mtime,
      device_id: override.device_id ?? live.deviceId,
      inode: override.inode ?? live.inode,
      link_count: live.linkCount,
      media_info: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
      verified_at: null,
      missing_since: null,
      discovered_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return file;
}

it("reports no drift for an empty library and for files recorded on their current device", async () => {
  expect(await libraryDeviceDrifted(ctx.handle.db)).toBe(false);
  await register("current.mkv");
  expect(await libraryDeviceDrifted(ctx.handle.db)).toBe(false);
});

it("reports drift when the same file now sits on another device number", async () => {
  await register("current.mkv");
  await register("renumbered.mkv", { device_id: "62" });
  expect(await libraryDeviceDrifted(ctx.handle.db)).toBe(true);
});

it("a missing file or another file at the path says nothing about the mount", async () => {
  const gone = await register("gone.mkv", { device_id: "62" });
  await rm(gone);
  await register("replaced.mkv", { device_id: "62", inode: "1" });
  expect(await libraryDeviceDrifted(ctx.handle.db)).toBe(false);
});
