import { existsSync, readdirSync } from "node:fs";
import fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { mintTestCapability } from "@mediarr/effects/testing";
import type * as FsOps from "./fsops.js";

// Simulate the Tower topology on one test volume: application data (/config) is a different
// device than the library roots. Only the device comparison is faked; every move is real.
const fakeDevice = vi.hoisted(() => ({ foreign: [] as string[] }));
vi.mock("./fsops.js", async (importOriginal) => {
  const actual = await importOriginal<typeof FsOps>();
  return {
    ...actual,
    sameDevice: async (a: string, b: string) => {
      const foreign = (p: string) =>
        fakeDevice.foreign.some((f) => path.resolve(p).startsWith(path.resolve(f)));
      if (foreign(a) !== foreign(b)) return false;
      return actual.sameDevice(a, b);
    },
  };
});

const { RecycleBin } = await import("./recycle.js");
const { RECYCLE_DIR_NAME, isMediarrInternalEntryName } = await import("./internal-entries.js");

const CAP = await mintTestCapability("FILESYSTEM_DESTRUCTIVE", "test.recycle");

describe("S2 per-filesystem recycle bin", () => {
  let db: TestDbContext;
  let tmp: string;
  let dataDir: string;
  let movies: string;
  let roots: string[];

  beforeEach(async () => {
    db = await createSqliteTestDb();
    tmp = await fsp.mkdtemp(path.join(tmpdir(), "mediarr-recycle-root-"));
    dataDir = path.join(tmp, "config");
    movies = path.join(tmp, "media", "movies");
    await fsp.mkdir(dataDir, { recursive: true });
    await fsp.mkdir(path.join(movies, "Film (2020)"), { recursive: true });
    roots = [movies];
    fakeDevice.foreign = [dataDir];
  });

  afterEach(async () => {
    fakeDevice.foreign = [];
    await db.cleanup();
    await fsp.rm(tmp, { recursive: true, force: true });
  });

  const bin = (moveFile?: ConstructorParameters<typeof RecycleBin>[3]) =>
    new RecycleBin(db.handle.db, path.join(dataDir, "recycle"), 14, moveFile, () => roots);

  const expireAll = () =>
    db.handle.db
      .updateTable("recycle_items")
      .set({ retention_until: "2000-01-01T00:00:00.000Z" })
      .execute();

  const media = async (name = "Film (2020).mkv", bytes = "synthetic-movie-bytes") => {
    const file = path.join(movies, "Film (2020)", name);
    await fsp.writeFile(file, bytes);
    return file;
  };

  it("recycles a library file into its own root's .mediarr-recycle with an atomic rename", async () => {
    const file = await media();
    const before = await fsp.lstat(file, { bigint: true });
    const item = await bin().recycleFile(CAP, file, "upgrade replaced this file");
    const recycleRoot = path.join(movies, RECYCLE_DIR_NAME);
    expect(path.dirname(path.dirname(item.recycle_path))).toBe(recycleRoot);
    const after = await fsp.lstat(item.recycle_path, { bigint: true });
    expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
    expect(existsSync(file)).toBe(false);
    // nothing is ever written to application data
    expect(existsSync(path.join(dataDir, "recycle"))).toBe(false);
    // media-server ignore markers
    expect(await fsp.readFile(path.join(recycleRoot, ".plexignore"), "utf8")).toBe("*\n");
    expect(existsSync(path.join(recycleRoot, ".ignore"))).toBe(true);
  });

  it("never copies media into application data when no same-filesystem location exists", async () => {
    const outside = path.join(tmp, "elsewhere", "loose.mkv");
    await fsp.mkdir(path.dirname(outside), { recursive: true });
    await fsp.writeFile(outside, "outside-every-root");
    const move = vi.fn();
    await expect(
      bin(move as never).recycleFile(CAP, outside, "cleanup")
    ).rejects.toThrow(/No same-filesystem recycle location/);
    expect(move).not.toHaveBeenCalled();
    expect(await fsp.readFile(outside, "utf8")).toBe("outside-every-root");
    const legacy = path.join(dataDir, "recycle");
    const copied = existsSync(legacy)
      ? readdirSync(legacy, { recursive: true }).filter((e) => String(e).endsWith(".mkv"))
      : [];
    expect(copied).toEqual([]);
    expect(await db.handle.db.selectFrom("recycle_intents").selectAll().execute()).toEqual([]);
  });

  it("restores into the original root after containment and identity re-checks", async () => {
    const file = await media();
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, file, "test");
    await recycle.restore(item.id);
    expect(await fsp.readFile(file, "utf8")).toBe("synthetic-movie-bytes");
  });

  it("refuses restore when a different object occupies the recycle path", async () => {
    const file = await media();
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, file, "test");
    // keep the old inode allocated so Linux cannot hand the same number to the new file
    await fsp.rename(item.recycle_path, `${item.recycle_path}.kept`);
    await fsp.writeFile(item.recycle_path, "synthetic-movie-bytes"); // same size, new inode
    await expect(recycle.restore(item.id)).rejects.toThrow(/different object/);
    expect(existsSync(file)).toBe(false);
  });

  it("P3-1: never purges or restores a recycled object that still has another name", async () => {
    const file = await media();
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, file, "test");
    // an interrupted link+unlink move leaves the original name on the recycled object
    await fsp.link(item.recycle_path, file);
    await expireAll();
    expect(await recycle.purgeExpired(CAP)).toMatchObject({ purged: 0, needsReview: 1 });
    expect(existsSync(item.recycle_path)).toBe(true);
    await expect(recycle.restore(item.id)).rejects.toThrow(/another name/);
    expect(await fsp.readFile(file, "utf8")).toBe("synthetic-movie-bytes");
  });

  it("restores and purges via the recorded recycle path after the root leaves the registration", async () => {
    const recycle = bin();
    const restored = await recycle.recycleFile(CAP, await media("a.mkv"), "test");
    const purged = await recycle.recycleFile(CAP, await media("b.mkv"), "test");
    roots = [];
    await recycle.restore(restored.id);
    expect(await fsp.readFile(restored.original_path, "utf8")).toBe("synthetic-movie-bytes");
    await expireAll();
    expect(await recycle.purgeExpired(CAP)).toMatchObject({ purged: 1, needsReview: 0 });
    expect(existsSync(purged.recycle_path)).toBe(false);
  });

  it("refuses to restore outside the root the item was recycled from", async () => {
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, await media(), "test");
    await db.handle.db
      .updateTable("recycle_items")
      .set({ original_path: path.join(tmp, "elsewhere", "x.mkv") })
      .where("id", "=", item.id)
      .execute();
    await expect(recycle.restore(item.id)).rejects.toThrow(/original library root/);
    expect(existsSync(item.recycle_path)).toBe(true);
  });

  it("skips (never marks purged) while the library root is unavailable", async () => {
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, await media(), "test");
    await expireAll();
    const bin_ = path.join(movies, RECYCLE_DIR_NAME);
    const offline = path.join(tmp, "offline-recycle");
    await fsp.rename(bin_, offline); // the share is unmounted: the whole area disappears
    expect(await recycle.purgeExpired(CAP)).toMatchObject({ purged: 0, skipped: 1 });
    const row = await db.handle.db
      .selectFrom("recycle_items")
      .select("purged_at")
      .where("id", "=", item.id)
      .executeTakeFirstOrThrow();
    expect(row.purged_at).toBeNull();
    await fsp.rename(offline, bin_);
    expect(await recycle.purgeExpired(CAP)).toMatchObject({ purged: 1, skipped: 0 });
    expect(existsSync(item.recycle_path)).toBe(false);
  });

  it("one failing item never aborts the run, and respects the owner's minimum age", async () => {
    const recycle = bin();
    const broken = await recycle.recycleFile(CAP, await media("a.mkv"), "test");
    const fine = await recycle.recycleFile(CAP, await media("b.mkv"), "test");
    await db.handle.db
      .updateTable("recycle_intents")
      .set({ expected: "{not json" })
      .where("id", "=", broken.id)
      .execute();
    await expireAll();
    // younger than the owner's 30-day minimum: nothing is considered
    expect(await recycle.purgeExpired(CAP, { olderThanDays: 30 })).toMatchObject({ purged: 0 });
    await db.handle.db
      .updateTable("recycle_items")
      .set({ deleted_at: "2000-01-01T00:00:00.000Z" })
      .execute();
    expect(await recycle.purgeExpired(CAP, { olderThanDays: 30 })).toMatchObject({
      purged: 1,
      failed: 1,
    });
    expect(existsSync(fine.recycle_path)).toBe(false);
    expect(existsSync(broken.recycle_path)).toBe(true);
  });

  it("purges only the recorded object; an identity mismatch becomes review work", async () => {
    const recycle = bin();
    const kept = await recycle.recycleFile(CAP, await media("a.mkv"), "test");
    const swapped = await recycle.recycleFile(CAP, await media("b.mkv"), "test");
    // keep the old inode allocated so Linux cannot hand the same number to the new file
    await fsp.rename(swapped.recycle_path, `${swapped.recycle_path}.kept`);
    await fsp.writeFile(swapped.recycle_path, "synthetic-movie-bytes");
    await expireAll();

    const first = await recycle.purgeExpired(CAP);
    expect(first).toMatchObject({ purged: 1, needsReview: 1 });
    expect(first.review).toEqual([{ id: swapped.id, reason: expect.any(String) }]);
    // the next daily run does not re-count it: it is already awaiting review
    expect(await recycle.purgeExpired(CAP)).toMatchObject({
      needsReview: 0,
      alreadyInReview: 1,
      review: [],
    });
    expect(existsSync(kept.recycle_path)).toBe(false);
    expect(await fsp.readFile(swapped.recycle_path, "utf8")).toBe("synthetic-movie-bytes");
    const rows = await db.handle.db
      .selectFrom("recycle_items")
      .select(["id", "purged_at"])
      .execute();
    expect(rows.find((r) => r.id === kept.id)?.purged_at).not.toBeNull();
    expect(rows.find((r) => r.id === swapped.id)?.purged_at).toBeNull();
    const intent = await db.handle.db
      .selectFrom("recycle_intents")
      .select("state")
      .where("id", "=", swapped.id)
      .executeTakeFirstOrThrow();
    expect(intent.state).toBe("needs_review");
  });

  it("purge refuses a path outside every recycle area and requires a capability", async () => {
    const recycle = bin();
    const item = await recycle.recycleFile(CAP, await media(), "test");
    const stray = path.join(movies, "Film (2020)", "not-recycle.mkv");
    await fsp.writeFile(stray, "synthetic-movie-bytes");
    await db.handle.db
      .updateTable("recycle_items")
      .set({ retention_until: "2000-01-01T00:00:00.000Z", recycle_path: stray })
      .where("id", "=", item.id)
      .execute();
    // @ts-expect-error — the low-level purge fails closed without a broker-issued capability
    await expect(recycle.purgeExpired()).rejects.toMatchObject({
      code: "EFFECT_CAPABILITY_REQUIRED",
    });
    expect(await recycle.purgeExpired(CAP)).toMatchObject({ purged: 0, needsReview: 1 });
    expect(existsSync(stray)).toBe(true);
  });

  it("names the recycle bin as a Mediarr-internal entry for every library walker", () => {
    expect(isMediarrInternalEntryName(RECYCLE_DIR_NAME)).toBe(true);
    expect(isMediarrInternalEntryName(".mediarr-dedup-1.stage")).toBe(true);
    expect(isMediarrInternalEntryName("Film (2020).mkv")).toBe(false);
  });
});
