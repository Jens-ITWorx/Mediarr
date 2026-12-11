import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { statIdentity } from "@mediarr/storage";
import { refreshRenumberedDevices, type DeviceRefreshAsset } from "./fileDeviceRefresh.js";
import { BookRepository } from "@mediarr/domain";
import { nextMediaAnalysisBatch } from "./mediaAnalysisSweep.js";

let dir: string;
let ctx: TestDbContext;
beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mediarr-device-refresh-"));
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
  await rm(dir, { recursive: true, force: true });
});

/** Registers a real file with its true identity, then overrides what was "recorded". */
async function recorded(name: string, override: Partial<DeviceRefreshAsset> = {}) {
  const file = path.join(dir, name);
  await writeFile(file, `fixture ${name}`);
  const s = await statIdentity(file);
  const now = new Date().toISOString();
  const row = {
    id: randomUUID(),
    path: file,
    size_bytes: s.sizeBytes,
    mtime: s.mtime,
    device_id: "62",
    inode: s.inode,
    ...override,
  };
  await ctx.handle.db
    .insertInto("file_assets")
    .values({
      ...row,
      size_bytes: Number(row.size_bytes),
      link_count: s.linkCount,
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
  return { row: row as DeviceRefreshAsset, live: s };
}
const stored = async (id: string) =>
  await ctx.handle.db
    .selectFrom("file_assets")
    .select(["device_id", "inode", "mtime", "size_bytes", "quick_hash", "media_info"])
    .where("id", "=", id)
    .executeTakeFirstOrThrow();

it("brings the recorded device number up to date for a file that is provably the same", async () => {
  const same = await recorded("same.mkv");
  const report = await refreshRenumberedDevices(ctx.handle.db, [same.row], {
    currentDevice: () => same.live.deviceId,
  });
  expect(report).toEqual({ refreshed: 1, held: 0, renumbered: 0, reobserved: 0 });
  expect((await stored(same.row.id)).device_id).toBe(same.live.deviceId);
  // The caller's row is updated too, so the same scan classifies it against the new number.
  expect(same.row.device_id).toBe(same.live.deviceId);
});

it("leaves a row alone when inode, size or modification time do not match", async () => {
  const otherInode = await recorded("inode.mkv", { inode: "1" });
  const otherSize = await recorded("size.mkv", { size_bytes: 1 });
  const otherTime = await recorded("time.mkv", { mtime: "2001-01-01T00:00:00.000Z" });
  const noInode = await recorded("noinode.mkv", { inode: null });
  const rows = [otherInode, otherSize, otherTime, noInode];
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    rows.map((entry) => entry.row),
    {
      currentDevice: () => otherInode.live.deviceId,
    }
  );
  expect(report).toEqual({ refreshed: 0, held: 4, renumbered: 0, reobserved: 0 });
  for (const entry of rows) expect((await stored(entry.row.id)).device_id).toBe("62");
});

it("does nothing for files the scan did not see, files without a recorded device and unchanged numbers", async () => {
  const unseen = await recorded("unseen.mkv");
  const noDevice = await recorded("nodevice.mkv", { device_id: null });
  const current = await recorded("current.mkv");
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ device_id: current.live.deviceId })
    .where("id", "=", current.row.id)
    .execute();
  current.row.device_id = current.live.deviceId;
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    [unseen.row, noDevice.row, current.row],
    {
      currentDevice: (assetPath) =>
        assetPath === unseen.row.path ? undefined : current.live.deviceId,
    }
  );
  expect(report).toEqual({ refreshed: 0, held: 0, renumbered: 0, reobserved: 0 });
  expect((await stored(unseen.row.id)).device_id).toBe("62");
  expect((await stored(noDevice.row.id)).device_id).toBeNull();
});

it("does not rewrite a row that changed after it was read, or a file that cannot be read", async () => {
  const raced = await recorded("raced.mkv");
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ device_id: "63" })
    .where("id", "=", raced.row.id)
    .execute();
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const report = await refreshRenumberedDevices(ctx.handle.db, [raced.row, gone.row], {
    currentDevice: () => raced.live.deviceId,
  });
  expect(report).toEqual({ refreshed: 0, held: 2, renumbered: 0, reobserved: 0 });
  expect((await stored(raced.row.id)).device_id).toBe("63");
  expect((await stored(gone.row.id)).device_id).toBe("62");
});

/** Enough provably unchanged files to prove that the folder itself was renumbered. */
async function provenFolder() {
  const same = [];
  for (let index = 0; index < 5; index++) same.push(await recorded(`same-${index}.mkv`));
  return same;
}

it("a proven folder renumbering corrects the number of a file that is gone, and nothing else", async () => {
  const same = await provenFolder();
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    [...same.map((entry) => entry.row), gone.row],
    {
      currentDevice: (assetPath) =>
        assetPath === gone.row.path ? undefined : same[0]!.live.deviceId,
      roots: [dir],
    }
  );
  expect(report).toEqual({ refreshed: 5, held: 0, renumbered: 1, reobserved: 0 });
  const row = await stored(gone.row.id);
  expect(row.device_id).toBe(same[0]!.live.deviceId);
  expect(row.inode).toBe(gone.live.inode);
  expect(row.mtime).toBe(gone.live.mtime);
});

it("a file rewritten in place gets its recorded identity brought up to date", async () => {
  const same = await provenFolder();
  const retagged = await recorded("retagged.flac");
  const resized = await recorded("resized.mkv");
  await ctx.handle.db
    .updateTable("file_assets")
    .set({ quick_hash: "old", media_info: "{}" })
    .where("id", "in", [retagged.row.id, resized.row.id])
    .execute();
  await utimes(
    retagged.row.path,
    new Date("2030-01-01T00:00:00Z"),
    new Date("2030-01-01T00:00:00Z")
  );
  await writeFile(resized.row.path, "a different, longer version of this file");
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    [...same.map((entry) => entry.row), retagged.row, resized.row],
    { currentDevice: () => same[0]!.live.deviceId, roots: [dir] }
  );
  expect(report).toEqual({ refreshed: 5, held: 0, renumbered: 0, reobserved: 2 });
  const tagged = await stored(retagged.row.id);
  const liveTagged = await statIdentity(retagged.row.path);
  expect(tagged).toMatchObject({
    device_id: liveTagged.deviceId,
    mtime: liveTagged.mtime,
    quick_hash: null,
    media_info: "{}",
  });
  const sized = await stored(resized.row.id);
  const liveSized = await statIdentity(resized.row.path);
  // A changed size means other content: the media details are read again.
  expect(sized).toMatchObject({
    device_id: liveSized.deviceId,
    quick_hash: null,
    media_info: null,
  });
  expect(Number(sized.size_bytes)).toBe(liveSized.sizeBytes);
});

it("offers changed document receipts to bounded analysis while preserving current and legacy metadata", async () => {
  const same = await provenFolder();
  const stale = await recorded("stale.epub"),
    fresh = await recorded("fresh.epub"),
    legacy = await recorded("legacy.epub");
  const books = new BookRepository(ctx.handle.db);
  const author = await books.createAuthor({ name: "Author" });
  const work = await books.addWork(author, { title: "Book" });
  const edition = await books.addEdition(work, { kind: "ebook" });
  for (const file of [stale, fresh, legacy])
    await books.attachFormatAsset(edition, file.row.id, "epub");
  const receipt = (entry: typeof stale, device = entry.row.device_id) =>
    JSON.stringify({
      documentFacts: {
        version: 1,
        binding: {
          id: entry.row.id,
          editionId: edition,
          format: "epub",
          path: entry.row.path,
          deviceId: device,
          inode: entry.row.inode,
          sizeBytes: Number(entry.row.size_bytes),
          mtime: entry.row.mtime,
        },
        source: {
          dev: device,
          ino: entry.row.inode,
          size: String(entry.row.size_bytes),
          mtimeNs: "1",
          ctimeNs: "1",
        },
        facts: { status: "verified", format: "epub" },
      },
    });
  const freshRaw = receipt(fresh, fresh.live.deviceId);
  for (const [entry, raw] of [
    [stale, receipt(stale)],
    [fresh, freshRaw],
    [legacy, "{}"],
  ] as const)
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ media_info: raw })
      .where("id", "=", entry.row.id)
      .execute();
  await refreshRenumberedDevices(
    ctx.handle.db,
    [...same.map((entry) => entry.row), stale.row, fresh.row, legacy.row],
    { currentDevice: () => same[0]!.live.deviceId, roots: [dir] }
  );
  expect((await stored(stale.row.id)).media_info).toBeNull();
  expect((await stored(fresh.row.id)).media_info).toBe(freshRaw);
  expect((await stored(legacy.row.id)).media_info).toBe("{}");
  const offered = (await nextMediaAnalysisBatch(ctx.handle.db, 100)).map((entry) => entry.id);
  expect(offered).toContain(stale.row.id);
  expect(offered).not.toContain(fresh.row.id);
  expect(offered).not.toContain(legacy.row.id);
});

it("without enough proof, or outside a registered folder, changed and absent files stay as recorded", async () => {
  const few = [await recorded("a.mkv"), await recorded("b.mkv")];
  const changed = await recorded("changed.mkv", { mtime: "2001-01-01T00:00:00.000Z" });
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const rows = [...few.map((entry) => entry.row), changed.row, gone.row];
  const currentDevice = (assetPath: string) =>
    assetPath === gone.row.path ? undefined : few[0]!.live.deviceId;
  expect(
    await refreshRenumberedDevices(ctx.handle.db, rows, { currentDevice, roots: [dir] })
  ).toEqual({
    refreshed: 2,
    held: 1,
    renumbered: 0,
    reobserved: 0,
  });
  expect((await stored(changed.row.id)).device_id).toBe("62");
  expect((await stored(gone.row.id)).device_id).toBe("62");

  // Enough proof, but the rows are not inside the registered folder the proof is about.
  const same = await provenFolder();
  const elsewhere = path.join(dir, "..", "not-registered");
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    [...same.map((entry) => entry.row), changed.row, gone.row],
    {
      currentDevice,
      roots: [elsewhere],
    }
  );
  expect(report).toEqual({ refreshed: 5, held: 1, renumbered: 0, reobserved: 0 });
});

it("files that moved to different numbers prove nothing about the folder", async () => {
  const same = await provenFolder();
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const real = same[0]!.live.deviceId;
  let calls = 0;
  const report = await refreshRenumberedDevices(
    ctx.handle.db,
    [...same.map((entry) => entry.row), gone.row],
    {
      currentDevice: (assetPath) => (assetPath === gone.row.path ? undefined : real),
      // One file reports another device than the rest: the evidence is not unanimous.
      identity: async (assetPath) => {
        const live = await statIdentity(assetPath);
        return ++calls === 3 ? { ...live, deviceId: "999" } : live;
      },
      roots: [dir],
    }
  );
  expect(report).toMatchObject({ refreshed: 5, renumbered: 0 });
  expect((await stored(gone.row.id)).device_id).toBe("62");
});

/** The state after an earlier scan: unchanged files already carry the current number. */
async function settledFolder(count = 5) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    const entry = await recorded(`settled-${index}.mkv`);
    const current = { device_id: entry.live.deviceId };
    await ctx.handle.db
      .updateTable("file_assets")
      .set(current)
      .where("id", "=", entry.row.id)
      .execute();
    Object.assign(entry.row, current);
    rows.push(entry);
  }
  return rows;
}
async function rewritten(count: number) {
  const rows = [];
  for (let index = 0; index < count; index++)
    rows.push(await recorded(`rewritten-${index}.flac`, { mtime: "2001-01-01T00:00:00.000Z" }));
  return rows;
}

it("a later scan proves the renumbering from the settled state and corrects what was left", async () => {
  const settled = await settledFolder();
  const changed = await rewritten(5);
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const real = settled[0]!.live.deviceId;
  const rows = [...settled, ...changed, gone].map((entry) => entry.row);
  const report = await refreshRenumberedDevices(ctx.handle.db, rows, {
    currentDevice: (assetPath) => (assetPath === gone.row.path ? undefined : real),
    roots: [dir],
  });
  expect(report).toEqual({ refreshed: 0, held: 0, renumbered: 1, reobserved: 5 });
  expect((await stored(gone.row.id)).device_id).toBe(real);
  for (const entry of changed)
    expect(await stored(entry.row.id)).toMatchObject({ device_id: real, mtime: entry.live.mtime });
});

it("the settled state proves nothing with too few rows, changed files or paths on another number", async () => {
  const gone = await recorded("gone.mkv");
  await rm(gone.row.path);
  const unchanged = async (entries: { row: DeviceRefreshAsset }[]) => {
    for (const entry of entries) expect((await stored(entry.row.id)).device_id).toBe("62");
    expect((await stored(gone.row.id)).device_id).toBe("62");
  };

  // Too few rows with the old number sit at their path.
  const settled = await settledFolder();
  const real = settled[0]!.live.deviceId;
  const few = await rewritten(4);
  const currentDevice = (assetPath: string) => (assetPath === gone.row.path ? undefined : real);
  const rows = [...settled, ...few, gone].map((entry) => entry.row);
  expect(
    await refreshRenumberedDevices(ctx.handle.db, rows, { currentDevice, roots: [dir] })
  ).toEqual({
    refreshed: 0,
    held: 4,
    renumbered: 0,
    reobserved: 0,
  });
  await unchanged(few);

  // Enough rows, but one of them sits on another number than the rest.
  const fifth = await recorded("rewritten-odd.flac", { mtime: "2001-01-01T00:00:00.000Z" });
  const mixed = await refreshRenumberedDevices(ctx.handle.db, [...rows, fifth.row], {
    currentDevice: (assetPath) => (assetPath === fifth.row.path ? "999" : currentDevice(assetPath)),
    roots: [dir],
  });
  expect(mixed).toMatchObject({ renumbered: 0, reobserved: 0 });
  await unchanged([...few, fifth]);

  // Enough rows on one number, but the already-current rows are not provably the same files.
  for (const entry of settled) {
    await ctx.handle.db
      .updateTable("file_assets")
      .set({ inode: "1" })
      .where("id", "=", entry.row.id)
      .execute();
    entry.row.inode = "1";
  }
  const unproven = await refreshRenumberedDevices(ctx.handle.db, [...rows, fifth.row], {
    currentDevice,
    roots: [dir],
  });
  expect(unproven).toEqual({ refreshed: 0, held: 5, renumbered: 0, reobserved: 0 });
  await unchanged([...few, fifth]);
});
